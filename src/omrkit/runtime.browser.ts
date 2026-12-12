// 浏览器侧 OMR 运行时：onnxruntime-web（纯 wasm 构建）。**只有这个文件碰 ort-web 与资源 URL**，
// 识别管线其余部分经 `runtime.ts` 的注入点拿推理能力（同 staffomr/browser.ts 的分工约定）。
import type { OmrRunOut, OmrRuntime } from "./runtime";

// ort 运行时（纯 wasm，免 jsep 26MB）经 Vite `?url` 引入：dev/build 都由 Vite 解析为
// 合法资源 URL。**不能**把这两个文件放 /public 再用 wasmPaths 字符串——onnxruntime-web 会对
// 其中的 .mjs 做动态 import()，而 Vite dev 拒绝把 /public 文件当模块加载。
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";

const BASE = import.meta.env.BASE_URL; // "/" 或 "/dolce/"
const REC_URL = `${BASE}redist/ocr/ch_PP-OCRv6_small_rec_infer.onnx`;
const DICT_URL = `${BASE}redist/ocr/ppocrv6_dict.txt`;
const DET_URL = `${BASE}redist/ocr/ch_PP-OCRv4_det_infer.onnx`;

const REC_H = 48; // warmup 张量边长，与 paddleocr.ts 的 REC_H 一致即可

type Ort = typeof import("onnxruntime-web/wasm");
type Session = Awaited<ReturnType<Ort["InferenceSession"]["create"]>>;
const wasmOptions = { executionProviders: ["wasm"] };

let _ort: Ort;
let _session: Session | null = null;
let _detSession: Session | null = null;
let _initPromise: Promise<void> | null = null;
let _detInitPromise: Promise<void> | null = null;

async function fetchAsset(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`OCR resource ${url}: HTTP ${response.status}`);
  return response;
}

async function fetchBinary(url: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetchAsset(url)).arrayBuffer());
}

/** 选图后，两个模型与 WASM 的下载和谱种判断、读图并行。 */
export function warmBrowserOcr(): void {
  void ensureDet().catch(() => {});
}

/** 是否 Chromium 系引擎（Chrome/Edge/Chromium/Windows WebView2）。
 *  仅这些引擎上 onnxruntime 的多线程 wasm worker 经验证稳定；WebKit（Tauri 在 macOS=WKWebView、
 *  Linux=WebKitGTK，及 Safari）的线程化 wasm worker 冷启动会挂死，且 ort 的 wasm 模块是全局单例，
 *  一旦卡住连单线程回退也救不回来 → 故 WebKit 上绝不尝试多线程。 */
function isChromiumEngine(): boolean {
  const uaData = (globalThis.navigator as { userAgentData?: { brands?: { brand: string }[] } } | undefined)?.userAgentData;
  if (uaData?.brands?.length) return uaData.brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand));
  return /Chrome\/\d/.test((globalThis.navigator as { userAgent?: string } | undefined)?.userAgent ?? "");
}

/** 期望线程数：显式 __ortThreads 优先（高级覆盖，自负 WebKit 风险）；否则需同时满足
 *  跨源隔离(SharedArrayBuffer 可用) + Chromium 引擎才开多线程，取 min(4, 核数)，否则恒为 1。 */
function desiredThreads(): number {
  const ov = (globalThis as { __ortThreads?: number }).__ortThreads;
  if (typeof ov === "number") return Math.max(1, ov);
  if (!(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) return 1;
  if (!isChromiumEngine()) return 1;
  const hw = (globalThis.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency ?? 4;
  return Math.min(4, Math.max(1, hw));
}

/** Promise 超时包装：超时即 reject（底层操作无法取消，由调用方走回退）。 */
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} 超时 ${ms}ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** 多线程 session 建成后用一个小张量检查响应，超时后以单线程配置重试。 */
async function createRecSession(model: Uint8Array): Promise<Session> {
  const threads = desiredThreads();
  _ort.env.wasm.numThreads = threads;
  const createSingle = () => withTimeout(_ort.InferenceSession.create(model, wasmOptions), 15000, "OCR create");
  if (threads <= 1) return createSingle();
  let session: Session | undefined;
  try {
    // 代理 Worker 会接管模型缓冲区。保留原数据以便初始化失败时重用。
    const input = _ort.env.wasm.proxy ? model.slice() : model;
    session = await withTimeout(_ort.InferenceSession.create(input, wasmOptions), 8000, "多线程 OCR create");
    // warmup：一张 1×3×48×48 全零张量，确认 worker 池能跑通 run。
    const warm = new _ort.Tensor("float32", new Float32Array(3 * REC_H * REC_H), [1, 3, REC_H, REC_H]);
    await withTimeout(session.run({ [session.inputNames[0]]: warm }), 8000, "多线程 OCR warmup");
    return session;
  } catch (e) {
    void session?.release().catch(() => {});
    console.warn("[OMR] 多线程 OCR 初始化失败/超时，回退单线程：", e);
    _ort.env.wasm.numThreads = 1;
    return createSingle();
  }
}

async function ensureRec(): Promise<void> {
  if (_session) return;
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    const [ort, wasm, model] = await Promise.all([
      import("onnxruntime-web/wasm"), fetchBinary(ortWasmUrl), fetchBinary(REC_URL),
    ]);
    // 下载结束后才进入初始化超时计时，慢网下仍能启用多线程。
    ort.env.wasm.wasmPaths = { mjs: new URL(ortMjsUrl, location.href).href };
    ort.env.wasm.wasmBinary = wasm;
    ort.env.wasm.proxy = isChromiumEngine() && typeof Worker !== "undefined";
    _ort = ort;
    try {
      _session = await createRecSession(model);
    } finally {
      delete ort.env.wasm.wasmBinary;
    }
  })().finally(() => { _initPromise = null; });
  return _initPromise;
}

async function ensureDet(): Promise<void> {
  if (_detSession) return;
  if (_detInitPromise) return _detInitPromise;
  _detInitPromise = (async () => {
    const [model] = await Promise.all([fetchBinary(DET_URL), ensureRec()]);
    _detSession = await withTimeout(_ort.InferenceSession.create(model, wasmOptions), 15000, "OCR detector create");
  })().finally(() => { _detInitPromise = null; });
  return _detInitPromise;
}

export const browserRuntime: OmrRuntime = {
  async prepare(model) {
    if (model === "det") await ensureDet();
    else await ensureRec();
  },
  async run(model, chw, dims): Promise<OmrRunOut> {
    await this.prepare(model);
    const sess = (model === "det" ? _detSession : _session)!;
    const tensor = new _ort.Tensor("float32", chw, dims);
    const o = (await sess.run({ [sess.inputNames[0]]: tensor }))[sess.outputNames[0]];
    return { data: o.data as Float32Array, dims: [...o.dims] };
  },
  async loadDict() {
    return (await fetchAsset(DICT_URL)).text();
  },
};
