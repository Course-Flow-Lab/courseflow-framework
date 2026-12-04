import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomId } from '../core/domain.ts';
import { AppError, badRequest, conflict, notFound } from '../core/errors.ts';
import type { Live } from '../core/sessions.ts';
import { allowedHost, type Cookie } from '../modules/net.ts';
import { proxyUrl } from '../core/network.ts';

function chromeProxyArgument(): string[] {
  const value = proxyUrl();
  if (!value) return [];
  try {
    const url = new URL(value);
    return [`--proxy-server=${url.protocol}//${url.host}`];
  } catch {
    return [];
  }
}

/** CDP 用前导点表示域 Cookie。旧数据未记录 host_only，沿用宿主原有的域匹配语义。 */
export function browserCookies(jar: Cookie[], allow: string[], now = Math.floor(Date.now() / 1000)) {
  return jar.filter((cookie) => allowedHost(allow, cookie.domain.replace(/^\./, '')) &&
    (!cookie.expires_at || cookie.expires_at <= 0 || cookie.expires_at > now)).map((cookie) => ({
      name: cookie.name, value: cookie.value,
      domain: (cookie.host_only === true ? '' : '.') + cookie.domain.replace(/^\./, ''),
      path: cookie.path || '/', secure: cookie.secure, httpOnly: cookie.http_only,
      ...(cookie.expires_at && cookie.expires_at > 0 ? { expires: cookie.expires_at } : {}),
    }));
}

type Event = { method: string; params: any; sessionId?: string };
class Cdp {
  private socket: WebSocket;
  private next = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  onEvent: (event: Event) => void = () => {};
  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      let message: any;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id) {
        const call = this.pending.get(message.id);
        if (!call) return;
        clearTimeout(call.timer); this.pending.delete(message.id);
        if (message.error) call.reject(conflict('browser_protocol_error', '官方浏览器操作未能完成'));
        else call.resolve(message.result ?? {});
      } else this.onEvent(message);
    });
    socket.addEventListener('close', () => this.close());
  }
  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(conflict('browser_unavailable', 'Chromium 调试连接超时')); }, 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(conflict('browser_unavailable', 'Chromium 调试连接失败')); }, { once: true });
    });
    return new Cdp(socket);
  }
  call(method: string, params: any = {}, sessionId?: string, timeoutMs = 20_000): Promise<any> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(conflict('browser_timeout', '官方页面操作超时，请稍后继续')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(conflict('browser_closed', '官方浏览器已关闭')); }
    });
  }
  close(): void {
    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(conflict('browser_closed', '官方浏览器已关闭')); }
    this.pending.clear();
    if (this.socket.readyState < 2) this.socket.close();
  }
}

type Page = { id: string; owner: string; platform: string; connectionId?: string; jobId?: string; generation?: number; child: ChildProcess; cdp: Cdp; sessionId: string; profile: string; allow: string[]; touched: number; observed: Record<string, unknown>; pendingObserved: Map<string, { path: string; status: number }>; captcha: boolean; images: Map<string, { requestId: string; mime: string; ready: boolean }> };

const TEST_CAPTCHA_SCRIPT = `(async () => {
  if (window.__courseflowTestCaptcha) return;
  window.__courseflowTestCaptcha = true;
  const state = window.__courseflowTestCaptchaState = { instance: null, verified: false, error: null };
  const loader = document.createElement('script');
  loader.src = 'https://www.zhihuishu.com/assets/ableCaptcha/ableCaptchaCommon.js';
  loader.onerror = () => { state.error = '加载官方验证码组件失败'; };
  loader.onload = () => {
    const popup = () => { if (state.instance) state.instance.popUp(); };
    window.initAbleYidunFallback({
      eleCapId: '#courseflow-captcha', width: '320px', showPop: true, enableClose: 1,
      capType: 'ImageFocusCombine',
      onSuccessAble: () => { state.verified = true; },
      onErrorAble: () => {}, onCloseAble: () => {},
      captchaIns: (instance) => { state.instance = instance; popup(); },
    });
  };
  document.head.appendChild(loader);
})()`;


/** 每个页面使用独立的无痕浏览器上下文，任务结束或暂停时立即关闭。 */
export class BrowserService {
  private pages = new Map<string, Page>();
  private directory: string;
  private executable: string;
  private timer: NodeJS.Timeout;
  constructor(dataDir: string, executable = process.env.CF_CHROMIUM ?? '/usr/bin/chromium') {
    this.directory = path.join(dataDir, 'browser-runtime');
    this.executable = executable;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.timer = setInterval(() => {
      for (const page of this.pages.values()) if (!page.jobId && Date.now() - page.touched > 90_000) void this.close(page.id);
    }, 30_000);
    this.timer.unref();
  }
  available(): boolean { return fs.existsSync(this.executable); }
  private require(id: string, entry: Live): Page {
    const page = this.pages.get(id);
    if (!page || page.owner !== entry.owner || page.platform !== entry.platform || page.connectionId !== entry.connectionId || page.jobId !== entry.job?.id || page.generation !== entry.job?.generation) throw notFound('官方浏览器页面已失效，请重新打开');
    page.touched = Date.now();
    return page;
  }
  private captchaPage(owner: string, jobId: string, generation?: number): Page | undefined {
    for (const page of this.pages.values()) {
      if (page.captcha && page.owner === owner && page.jobId === jobId &&
          (generation === undefined || page.generation === generation)) return page;
    }
    return undefined;
  }
  hasCaptcha(owner: string, jobId: string, generation?: number): boolean {
    return this.captchaPage(owner, jobId, generation) !== undefined;
  }
  /** Admin-only lab page: the official widget without a task or platform account. */
  async openTestCaptcha(owner: string): Promise<{ page: string; manual: boolean }> {
    const existing = this.captchaPage(owner, 'captcha-test');
    if (existing) await this.close(existing.id);
    const entry: Live = {
      handle: 'captcha-test', owner, platform: 'zhs', kind: 'session',
      cookies: [], token: '', expires_at: 0, job: { id: 'captcha-test', generation: 1 },
    };
    const opened = await this.open(entry, ['studyvideoh5.zhihuishu.com'], {
      url: 'https://studyvideoh5.zhihuishu.com/stuStudy', purpose: 'captcha',
    }) as { page: string; manual: boolean };
    await this.evaluate(entry, opened.page, TEST_CAPTCHA_SCRIPT);
    return opened;
  }
  async closeTestCaptcha(owner: string): Promise<void> {
    const page = this.captchaPage(owner, 'captcha-test');
    if (page) await this.close(page.id);
  }
  async open(entry: Live, allow: string[], input: Record<string, unknown>, check: () => void = () => {}) {
    if (!this.available()) throw conflict('browser_unavailable', '未找到 Chromium，请设置 CF_CHROMIUM 后重启服务');
    const url = typeof input.url === 'string' ? input.url : '';
    let target: URL;
    try { target = new URL(url); } catch { throw badRequest('官方页面地址无效'); }
    if (target.protocol !== 'https:' || !allowedHost(allow, target.hostname) || target.username || target.password) throw badRequest('官方页面超出模块网络权限');
    if (this.pages.size >= 4) throw conflict('browser_limit', '官方浏览器页面已达到并发上限，请稍后继续');
    const profile = fs.mkdtempSync(path.join(this.directory, 'page-'));
    // 临时无痕上下文由宿主注入 Cookie，无需访问桌面密钥环；账号持久化仍由 Vault 加密。
    const child = spawn(this.executable, ['--headless=new', '--password-store=basic', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-background-networking', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required', ...chromeProxyArgument(), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let cdp: Cdp | undefined;
    try {
      const socketUrl = await new Promise<string>((resolve, reject) => {
        let tail = '';
        const timer = setTimeout(() => reject(conflict('browser_unavailable', 'Chromium 启动超时')), 10_000);
        child.once('error', () => { clearTimeout(timer); reject(conflict('browser_unavailable', 'Chromium 启动失败')); });
        child.once('exit', () => { clearTimeout(timer); reject(conflict('browser_unavailable', 'Chromium 已退出')); });
        child.stderr!.on('data', (chunk) => {
          tail = (tail + String(chunk)).slice(-4096);
          const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/.exec(tail);
          if (match) { clearTimeout(timer); resolve(match[1]!); }
        });
      });
      cdp = await Cdp.connect(socketUrl);
      const { browserContextId } = await cdp.call('Target.createBrowserContext');
      const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
      await cdp.call('Page.enable', {}, sessionId);
      await cdp.call('Network.enable', {}, sessionId);
      await cdp.call('Runtime.enable', {}, sessionId);
      const cookies = browserCookies(entry.cookies, allow);
      if (cookies.length) await cdp.call('Network.setCookies', { cookies }, sessionId);
      const page: Page = { id: randomId(), owner: entry.owner, platform: entry.platform, connectionId: entry.connectionId, jobId: entry.job?.id, generation: entry.job?.generation, child, cdp, sessionId, profile, allow, touched: Date.now(), observed: {}, pendingObserved: new Map(), captcha: input.purpose === 'captcha', images: new Map() };
      this.pages.set(page.id, page);
      const patterns = Array.isArray(input.observe_urls) ? input.observe_urls.filter((s): s is string => typeof s === 'string' && s.startsWith('/') && s.length < 150).slice(0, 10) : [];
      cdp.onEvent = (event) => {
        if (event.sessionId !== sessionId) return;
        if (page.captcha && event.method === 'Fetch.requestPaused') {
          // Retain the official origin and cookies without starting the learning app itself.
          void page.cdp.call('Fetch.fulfillRequest', {
            requestId: event.params.requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>验证码</title><div id="courseflow-captcha"></div></html>').toString('base64'),
          }, sessionId).then(() => page.cdp.call('Fetch.disable', {}, sessionId)).catch(() => {});
        } else void this.observe(page, patterns, event).catch(() => {});
      };
      child.once('exit', () => { this.pages.delete(page.id); cdp!.close(); fs.rmSync(profile, { recursive: true, force: true }); });
      if (page.captcha) await cdp.call('Fetch.enable', { patterns: [{ urlPattern: url, resourceType: 'Document', requestStage: 'Request' }] }, sessionId);
      check();
      await cdp.call('Page.navigate', { url }, sessionId);
      check();
      return { page: page.id, ...(page.captcha ? { manual: true } : {}) };
    } catch (error) {
      for (const [id, page] of this.pages) if (page.child === child) this.pages.delete(id);
      cdp?.close(); child.kill('SIGTERM');
      fs.rmSync(profile, { recursive: true, force: true });
      throw error;
    }
  }
  private async observe(page: Page, patterns: string[], event: Event) {
    if (event.method === 'Network.responseReceived' && event.params.response?.url?.startsWith('https:')) {
      const response = event.params.response;
      if (page.captcha && response.mimeType?.startsWith('image/') && response.url.length <= 4096) {
        page.images.set(response.url, { requestId: event.params.requestId, mime: response.mimeType, ready: false });
        if (page.images.size > 32) page.images.delete(page.images.keys().next().value!);
      }
      const pathname = new URL(response.url).pathname;
      const pattern = patterns.find((p) => pathname.endsWith(p));
      if (pattern) page.pendingObserved.set(event.params.requestId, { path: pattern, status: response.status });
    } else if (event.method === 'Network.loadingFinished') {
      for (const [url, image] of page.images) if (image.requestId === event.params.requestId) {
        if (event.params.encodedDataLength > 2 * 1024 * 1024) page.images.delete(url);
        else image.ready = true;
      }
      const pending = page.pendingObserved.get(event.params.requestId);
      if (!pending) return;
      page.pendingObserved.delete(event.params.requestId);
      const { body } = await page.cdp.call('Network.getResponseBody', { requestId: event.params.requestId }, page.sessionId);
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { page.observed[pending.path] = { error: '平台观看记录响应无法解析' }; return; }
      const code = String(parsed.status ?? parsed.code ?? '');
      const error = pending.status >= 400 || parsed.success === false || !['', '0', '200'].includes(code);
      page.observed[pending.path] = { loaded: !error, ...(error ? { code: ['401', '403'].includes(code) || [401, 403].includes(pending.status) ? 'platform_login_expired' : 'platform_verification_required', error: ['401', '403'].includes(code) || [401, 403].includes(pending.status) ? '平台登录已过期' : '平台观看记录读取或保存失败，请核对验证提示' } : {}) };
    }
  }
  /**
   * A manual-captcha view: only the official popup, in page CSS pixels. The web UI
   * displays this image and sends pointer positions back through captchaMouse.
   */
  async captchaView(owner: string, jobId: string): Promise<Record<string, unknown>> {
    const page = this.captchaPage(owner, jobId);
    if (!page) return { state: 'unavailable' };
    let rect: any;
    try {
      const value = await page.cdp.call('Runtime.evaluate', {
        expression: `(() => { const el = document.querySelector('.yidun--popup'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
        returnByValue: true,
      }, page.sessionId);
      rect = value.result?.value;
    } catch {
      return { state: 'unavailable' };
    }
    if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0)) return { state: 'loading' };
    try {
      const screenshot = await page.cdp.call('Page.captureScreenshot', {
        format: 'png',
        clip: { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height), scale: 1 },
      }, page.sessionId);
      return {
        state: 'ready', image: screenshot.data, mime: 'image/png',
        x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height),
      };
    } catch {
      return { state: 'unavailable' };
    }
  }
  /** Pointer input for a manual captcha, after the task owner has been checked by the HTTP layer. */
  async captchaMouse(owner: string, jobId: string, action: Record<string, unknown>): Promise<unknown> {
    const page = this.captchaPage(owner, jobId);
    if (!page) throw notFound('当前没有等待人工处理的验证码');
    return this.mousePage(page, action);
  }
  /** Original page-loaded bytes retain PNG alpha; fetching the image again could change it. */
  async image(entry: Live, id: string, url: string): Promise<{ image: string; mime: string }> {
    const page = this.require(id, entry);
    const image = page.captcha ? page.images.get(url) : undefined;
    if (!image?.ready) throw conflict('browser_image_unavailable', '当前验证码图片尚未加载或已失效');
    const { body, base64Encoded } = await page.cdp.call('Network.getResponseBody', { requestId: image.requestId }, page.sessionId);
    const buffer = Buffer.from(body, base64Encoded ? 'base64' : 'utf8');
    if (!buffer.length || buffer.length > 2 * 1024 * 1024) throw badRequest('验证码图片为空或超过 2 MiB');
    return { image: buffer.toString('base64'), mime: image.mime };
  }
  /** Real pointer input for React Flow / drag-only widgets. */
  async mouse(entry: Live, id: string, action: Record<string, unknown>): Promise<unknown> {
    return this.mousePage(this.require(id, entry), action);
  }
  private async mousePage(page: Page, action: Record<string, unknown>): Promise<unknown> {
    const coordinate = (value: unknown, name: string): number => {
      const number = Number(value);
      if (!Number.isFinite(number) || Math.abs(number) > 20_000) throw badRequest(`鼠标坐标 ${name} 无效`);
      return number;
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const dispatch = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
      page.cdp.call('Input.dispatchMouseEvent', { type, x, y, ...extra }, page.sessionId);
    const type = String(action.type ?? '');
    if (type === 'press' || type === 'move' || type === 'release') {
      const x = coordinate(action.x, 'x');
      const y = coordinate(action.y, 'y');
      if (type === 'press') {
        await dispatch('mouseMoved', x, y);
        await dispatch('mousePressed', x, y, { button: 'left', clickCount: 1 });
      } else if (type === 'move') {
        await dispatch('mouseMoved', x, y);
      } else {
        await dispatch('mouseReleased', x, y, { button: 'left', clickCount: 1 });
      }
      return { ok: true };
    }
    if (type === 'click') {
      const x = coordinate(action.x, 'x');
      const y = coordinate(action.y, 'y');
      await dispatch('mousePressed', x, y, { button: 'left', clickCount: 1 });
      await dispatch('mouseReleased', x, y, { button: 'left', clickCount: 1 });
      return { ok: true };
    }
    if (type === 'drag') {
      const from = action.from as Record<string, unknown> | undefined;
      const to = action.to as Record<string, unknown> | undefined;
      if (!from || !to) throw badRequest('拖拽需要 from/to 坐标');
      const startX = coordinate(from.x, 'from.x');
      const startY = coordinate(from.y, 'from.y');
      const endX = coordinate(to.x, 'to.x');
      const endY = coordinate(to.y, 'to.y');
      await dispatch('mouseMoved', startX, startY);
      await dispatch('mousePressed', startX, startY, { button: 'left', clickCount: 1 });
      await sleep(60);
      const steps = Math.max(2, Math.min(30, Number(action.steps ?? 12) || 12));
      for (let step = 1; step <= steps; step += 1) {
        const x = startX + ((endX - startX) * step) / steps;
        const y = startY + ((endY - startY) * step) / steps;
        await dispatch('mouseMoved', x, y);
        await sleep(8);
      }
      await sleep(80);
      await dispatch('mouseReleased', endX, endY, { button: 'left', clickCount: 1 });
      await sleep(200);
      return { ok: true };
    }
    throw badRequest('不支持的鼠标操作');
  }

  async evaluate(entry: Live, id: string, expression: string): Promise<unknown> {    const page = this.require(id, entry);
    if (expression.length > 2_000_000) throw badRequest('官方页面脚本过长');
    const location = await page.cdp.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, page.sessionId);
    const url = new URL(location.result?.value || 'about:blank');
    if (url.href === 'about:blank') return { loading: true };
    if (url.protocol !== 'https:' || !allowedHost(page.allow, url.hostname)) throw conflict('platform_login_expired', '官方页面已跳转，请重新连接平台');
    await page.cdp.call('Runtime.evaluate', { expression: `window.__courseflowObserved=${JSON.stringify(page.observed)}` }, page.sessionId);
    const value = await page.cdp.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, timeout: 42_000 }, page.sessionId, 45_000);
    if (value.exceptionDetails) throw new AppError(502, 'browser_page_error', '官方页面尚未就绪或操作失败，请稍后继续');
    const result = value.result?.value ?? null;
    if (JSON.stringify(result).length > 4_000_000) throw conflict('browser_page_error', '官方页面返回内容过大');
    return result;
  }
  async close(id: string): Promise<void> {
    const page = this.pages.get(id);
    if (!page) return;
    this.pages.delete(id); page.cdp.close(); page.child.kill('SIGTERM');
    const timer = setTimeout(() => page.child.kill('SIGKILL'), 3000); timer.unref();
    if (page.child.exitCode === null && page.child.signalCode === null) await new Promise<void>((resolve) => page.child.once('exit', () => resolve()));
    clearTimeout(timer); fs.rmSync(page.profile, { recursive: true, force: true });
  }
  cancelJob(id: string): Promise<unknown[]> { return Promise.all([...this.pages.values()].filter((p) => p.jobId === id).map((p) => this.close(p.id))); }
  async closeOwned(entry: Live, id: string): Promise<void> { this.require(id, entry); await this.close(id); }
  async shutdown(): Promise<void> { clearInterval(this.timer); await Promise.all([...this.pages.keys()].map((id) => this.close(id))); }
}
