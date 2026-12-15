//! Offline AssemblyScript-to-WASM compiler backed by macOS `JavaScriptCore.framework`
//! and validated against Space's `wasmi` sandbox policies.

use anyhow::{Context, Result, anyhow, bail, ensure};
use crossbeam_channel::{Sender, bounded, unbounded};
use flate2::read::GzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    ffi::{CString, c_char, c_void},
    io::Read,
    ptr,
    sync::{Arc, Mutex, OnceLock},
};
use wasmi::{Engine, ExternType, Module};

pub const MAX_SCRIPT_SOURCE_BYTES: usize = 64 * 1024;
pub const MAX_COMPILED_WASM_BYTES: usize = 256 * 1024;
pub const ENTITY_FUEL: i32 = 100_000;
const MAX_CACHE_ENTRIES: usize = 128;
const MEMORY_PAGES_SECTION: &str = "entity-memory-pages";
const INSTANCE_POLICY_SECTION: &str = "entity-instance-policy";

static ASC_BUNDLE_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/asc_bundle.js.gz"));

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InstancePolicy {
    pub explicit_start: bool,
    pub resettable: bool,
}

#[derive(Clone)]
pub struct CompiledScript {
    pub module: Module,
    pub initial_pages: u32,
    pub policy: InstancePolicy,
    pub code_sha256: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompileOutput {
    ok: bool,
    wasm_base64: Option<String>,
    error: Option<String>,
}

enum OpaqueJSContextGroup {}
enum OpaqueJSContext {}
enum OpaqueJSValue {}
enum OpaqueJSString {}

type JSContextGroupRef = *const OpaqueJSContextGroup;
type JSGlobalContextRef = *mut OpaqueJSContext;
type JSContextRef = *const OpaqueJSContext;
type JSValueRef = *const OpaqueJSValue;
type JSStringRef = *mut OpaqueJSString;

#[link(name = "JavaScriptCore", kind = "framework")]
unsafe extern "C" {
    fn JSGlobalContextCreateInGroup(
        group: JSContextGroupRef,
        global_object_class: *const c_void,
    ) -> JSGlobalContextRef;
    fn JSGlobalContextRelease(ctx: JSGlobalContextRef);
    fn JSEvaluateScript(
        ctx: JSContextRef,
        script: JSStringRef,
        this_object: JSValueRef,
        source_url: JSStringRef,
        starting_line_number: i32,
        exception: *mut JSValueRef,
    ) -> JSValueRef;
    fn JSValueToStringCopy(
        ctx: JSContextRef,
        value: JSValueRef,
        exception: *mut JSValueRef,
    ) -> JSStringRef;
    fn JSStringCreateWithUTF8CString(string: *const c_char) -> JSStringRef;
    fn JSStringGetMaximumUTF8CStringSize(string: JSStringRef) -> usize;
    fn JSStringGetUTF8CString(
        string: JSStringRef,
        buffer: *mut c_char,
        buffer_size: usize,
    ) -> usize;
    fn JSStringRelease(string: JSStringRef);
}

struct JscContext {
    ctx: JSGlobalContextRef,
}

impl Drop for JscContext {
    fn drop(&mut self) {
        if !self.ctx.is_null() {
            unsafe { JSGlobalContextRelease(self.ctx) };
        }
    }
}

impl JscContext {
    fn new() -> Result<Self> {
        let ctx = unsafe { JSGlobalContextCreateInGroup(ptr::null(), ptr::null()) };
        ensure!(
            !ctx.is_null(),
            "Failed to initialize JavaScriptCore context"
        );
        Ok(Self { ctx })
    }

    fn value_to_string(&self, val: JSValueRef) -> Result<String> {
        if val.is_null() {
            return Ok(String::new());
        }
        let mut ex: JSValueRef = ptr::null();
        let js_str = unsafe { JSValueToStringCopy(self.ctx, val, &mut ex) };
        ensure!(
            !js_str.is_null(),
            "JavaScriptCore failed converting value to string"
        );
        let cap = unsafe { JSStringGetMaximumUTF8CStringSize(js_str) };
        let mut buf = vec![0_u8; cap.max(1)];
        let written =
            unsafe { JSStringGetUTF8CString(js_str, buf.as_mut_ptr().cast::<c_char>(), buf.len()) };
        unsafe { JSStringRelease(js_str) };
        let nul = written.saturating_sub(1).min(buf.len());
        Ok(String::from_utf8_lossy(&buf[..nul]).into_owned())
    }

    fn eval(&self, script: &str) -> Result<String> {
        let c_script = CString::new(script).context("Script contains interior NUL byte")?;
        let js_script = unsafe { JSStringCreateWithUTF8CString(c_script.as_ptr()) };
        ensure!(!js_script.is_null(), "Failed allocating JSStringRef");
        let mut exception: JSValueRef = ptr::null();
        let value = unsafe {
            JSEvaluateScript(
                self.ctx,
                js_script,
                ptr::null(),
                ptr::null_mut(),
                1,
                &mut exception,
            )
        };
        unsafe { JSStringRelease(js_script) };
        if !exception.is_null() {
            let msg = self
                .value_to_string(exception)
                .unwrap_or_else(|_| "JavaScriptCore exception".to_owned());
            bail!("{msg}");
        }
        self.value_to_string(value)
    }
}

const JSC_BOOTSTRAP: &str = r#"
globalThis.self = globalThis;
globalThis.WorkerGlobalScope = function() {};
globalThis.console = {
  log: function() {},
  warn: function() {},
  error: function() {},
  info: function() {},
  debug: function() {}
};
globalThis.performance = {
  now: function() { return Date.now(); }
};
globalThis.TextEncoder = function TextEncoder() {};
globalThis.TextEncoder.prototype.encode = function(str) {
  str = String(str === undefined ? '' : str);
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var cp = str.charCodeAt(i);
    if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < str.length) {
      var low = str.charCodeAt(i + 1);
      if (low >= 0xDC00 && low <= 0xDFFF) {
        cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
        i++;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
      out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    } else {
      out.push(
        0xF0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3F),
        0x80 | ((cp >> 6) & 0x3F),
        0x80 | (cp & 0x3F)
      );
    }
  }
  return new Uint8Array(out);
};
globalThis.TextDecoder = function TextDecoder() {};
globalThis.TextDecoder.prototype.decode = function(input) {
  if (!input) return '';
  var bytes = input instanceof Uint8Array
    ? input
    : (ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input));
  var out = '';
  for (var i = 0; i < bytes.length; ) {
    var b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xE0) === 0xC0 && i < bytes.length) {
      var b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1F) << 6) | (b1 & 0x3F));
    } else if ((b0 & 0xF0) === 0xE0 && i + 1 < bytes.length) {
      var b1 = bytes[i++];
      var b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F));
    } else if ((b0 & 0xF8) === 0xF0 && i + 2 < bytes.length) {
      var b1 = bytes[i++];
      var b2 = bytes[i++];
      var b3 = bytes[i++];
      var cp = (((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F)) - 0x10000;
      out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
    } else {
      out += '\uFFFD';
    }
  }
  return out;
};
(function() {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  if (typeof globalThis.atob !== 'function') {
    globalThis.atob = function(str) {
      var s = String(str).replace(/[\t\n\f\r ]+/g, '');
      if (s.length % 4 === 1) throw new Error('Invalid base64');
      var out = '';
      for (var i = 0; i < s.length; i += 4) {
        var c1 = chars.indexOf(s.charAt(i));
        var c2 = chars.indexOf(s.charAt(i + 1));
        var c3 = i + 2 < s.length ? chars.indexOf(s.charAt(i + 2)) : 64;
        var c4 = i + 3 < s.length ? chars.indexOf(s.charAt(i + 3)) : 64;
        var a = (c1 << 2) | (c2 >> 4);
        out += String.fromCharCode(a);
        if (c3 !== 64 && c3 >= 0) {
          out += String.fromCharCode(((c2 & 15) << 4) | (c3 >> 2));
        }
        if (c4 !== 64 && c4 >= 0) {
          out += String.fromCharCode(((c3 & 3) << 6) | c4);
        }
      }
      return out;
    };
  }
  if (typeof globalThis.btoa !== 'function') {
    globalThis.btoa = function(str) {
      str = String(str);
      var out = '';
      for (var i = 0; i < str.length; i += 3) {
        var a = str.charCodeAt(i) & 0xff;
        var b = i + 1 < str.length ? str.charCodeAt(i + 1) & 0xff : 0;
        var c = i + 2 < str.length ? str.charCodeAt(i + 2) & 0xff : 0;
        var t = (a << 16) | (b << 8) | c;
        out += chars.charAt((t >> 18) & 63)
          + chars.charAt((t >> 12) & 63)
          + (i + 1 < str.length ? chars.charAt((t >> 6) & 63) : '=')
          + (i + 2 < str.length ? chars.charAt(t & 63) : '=');
      }
      return out;
    };
  }
})();
if (typeof globalThis.URL !== 'function') {
  globalThis.URL = function URL(input, base) {
    var s = String(input);
    if (base && s.indexOf('://') === -1 && s.indexOf('data:') !== 0) {
      var b = String(base);
      var idx = b.lastIndexOf('/');
      s = (idx >= 0 ? b.slice(0, idx + 1) : '') + s.replace(/^\.\//, '');
    }
    this.href = s;
    this.pathname = s;
    this.toString = function() { return this.href; };
  };
}
globalThis.fetch = function(input) {
  var url = typeof input === 'string' ? input : String(input && input.href || input);
  if (url.indexOf('data:') !== 0) {
    return Promise.reject(new Error('Offline sandbox blocks network fetch: ' + url));
  }
  var comma = url.indexOf(',');
  if (comma < 0) return Promise.reject(new Error('Malformed data URL'));
  var meta = url.slice(5, comma);
  var body = url.slice(comma + 1);
  var bytes;
  if (/;base64$/i.test(meta)) {
    var raw = atob(body);
    bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(body));
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    arrayBuffer: function() { return Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)); },
    text: function() { return Promise.resolve(new TextDecoder().decode(bytes)); }
  });
};
if (typeof WebAssembly === 'object' && WebAssembly) {
  WebAssembly.compile = function(bytes) {
    return Promise.resolve(new WebAssembly.Module(bytes));
  };
  WebAssembly.instantiate = function(modOrBytes, imports) {
    var mod = modOrBytes instanceof WebAssembly.Module ? modOrBytes : new WebAssembly.Module(modOrBytes);
    var instance = new WebAssembly.Instance(mod, imports);
    return Promise.resolve(modOrBytes instanceof WebAssembly.Module ? instance : { module: mod, instance: instance });
  };
  WebAssembly.instantiateStreaming = function(respPromise, imports) {
    return Promise.resolve(respPromise)
      .then(function(r) { return r.arrayBuffer(); })
      .then(function(buf) { return WebAssembly.instantiate(buf, imports); });
  };
}
"#;

struct CompilerWorker {
    jsc: JscContext,
}

impl CompilerWorker {
    fn boot() -> Result<Self> {
        let jsc = JscContext::new()?;
        jsc.eval(JSC_BOOTSTRAP)
            .context("Bootstrap JavaScriptCore offline runtime")?;
        let mut decoder = GzDecoder::new(ASC_BUNDLE_GZ);
        let mut bundle = String::new();
        decoder
            .read_to_string(&mut bundle)
            .context("Decompress AssemblyScript compiler bundle")?;
        let wrapped = format!(
            "var __ascReady = false;\nvar __ascBootError = '';\n(async () => {{\n{bundle}\n}})().then(function() {{ __ascReady = true; }}, function(e) {{ __ascBootError = String(e && e.stack || e || 'boot error'); }});"
        );
        jsc.eval(&wrapped)
            .context("Evaluate bundled AssemblyScript compiler")?;
        for _ in 0..8 {
            let err = jsc.eval("__ascBootError")?;
            if !err.is_empty() {
                bail!("AssemblyScript bundle initialization failed: {err}");
            }
            if jsc.eval("__ascReady")? == "true" {
                return Ok(Self { jsc });
            }
            let _ = jsc.eval("void 0");
        }
        bail!("AssemblyScript compiler bundle did not finish initialization")
    }

    fn compile_wasm_bytes(&self, source: &str) -> Result<Vec<u8>> {
        let encoded = serde_json::to_string(source)?;
        let script = format!(
            "var __compileOut = '';\nvar __compileErr = '';\nglobalThis.compileEntityWasmJson({encoded}).then(function(r) {{ __compileOut = r; }}, function(e) {{ __compileErr = String(e && e.message || e); }});"
        );
        self.jsc.eval(&script)?;
        for _ in 0..16 {
            let err = self.jsc.eval("__compileErr")?;
            if !err.is_empty() {
                bail!("{err}");
            }
            let out = self.jsc.eval("__compileOut")?;
            if !out.is_empty() {
                let parsed: CompileOutput =
                    serde_json::from_str(&out).context("Parse compiler JSON output")?;
                if !parsed.ok {
                    bail!(
                        "{}",
                        parsed
                            .error
                            .unwrap_or_else(|| "AssemblyScript compilation failed".to_owned())
                    );
                }
                let b64 = parsed
                    .wasm_base64
                    .context("Missing compiled WASM base64 payload")?;
                return decode_base64(&b64);
            }
            let _ = self.jsc.eval("void 0");
        }
        bail!("AssemblyScript compiler timed out draining microtasks")
    }
}

struct CompileJob {
    source: String,
    reply: Sender<Result<CompiledScript>>,
}

static COMPILER_TX: OnceLock<Sender<CompileJob>> = OnceLock::new();
static CACHE: OnceLock<Mutex<ScriptCache>> = OnceLock::new();

#[derive(Default)]
struct ScriptCache {
    map: HashMap<[u8; 32], Arc<CompiledScript>>,
    order: VecDeque<[u8; 32]>,
}

impl ScriptCache {
    fn get(&self, hash: &[u8; 32]) -> Option<Arc<CompiledScript>> {
        self.map.get(hash).cloned()
    }

    fn insert(&mut self, hash: [u8; 32], value: CompiledScript) -> Arc<CompiledScript> {
        let arc = Arc::new(value);
        if self.map.insert(hash, Arc::clone(&arc)).is_none() {
            self.order.push_back(hash);
            while self.order.len() > MAX_CACHE_ENTRIES {
                if let Some(old) = self.order.pop_front() {
                    self.map.remove(&old);
                }
            }
        }
        arc
    }
}

pub fn shared_engine() -> &'static Engine {
    static ENGINE: OnceLock<Engine> = OnceLock::new();
    ENGINE.get_or_init(|| {
        let mut config = wasmi::Config::default();
        config.wasm_simd(false);
        config.wasm_multi_memory(false);
        config.wasm_tail_call(false);
        Engine::new(&config)
    })
}

fn compiler_sender() -> &'static Sender<CompileJob> {
    COMPILER_TX.get_or_init(|| {
        let (tx, rx) = unbounded::<CompileJob>();
        std::thread::Builder::new()
            .name("space-asc-compiler".into())
            .spawn(move || {
                let mut worker: Option<Result<CompilerWorker, String>> = None;
                while let Ok(job) = rx.recv() {
                    let result = (|| {
                        let worker_res = worker.get_or_insert_with(|| {
                            CompilerWorker::boot().map_err(|e| format!("{e:#}"))
                        });
                        let worker = worker_res.as_ref().map_err(|e| anyhow!("{e}"))?;
                        let wasm = worker.compile_wasm_bytes(&job.source)?;
                        validate_and_wrap_wasm(&wasm, &job.source)
                    })();
                    let _ = job.reply.send(result);
                }
            })
            .expect("spawn space-asc-compiler thread");
        tx
    })
}

pub fn compile_entity_script(source: &str) -> Result<Arc<CompiledScript>> {
    ensure!(
        source.len() <= MAX_SCRIPT_SOURCE_BYTES,
        "AssemblyScript source exceeds 64 KiB"
    );
    let hash: [u8; 32] = Sha256::digest(source.as_bytes()).into();
    let cache = CACHE.get_or_init(|| Mutex::new(ScriptCache::default()));
    if let Some(hit) = cache.lock().unwrap().get(&hash) {
        return Ok(hit);
    }
    let (reply_tx, reply_rx) = bounded(1);
    compiler_sender()
        .send(CompileJob {
            source: source.to_owned(),
            reply: reply_tx,
        })
        .map_err(|_| anyhow!("AssemblyScript compiler thread stopped"))?;
    let compiled = reply_rx
        .recv()
        .context("AssemblyScript compiler cancelled")??;
    Ok(cache.lock().unwrap().insert(hash, compiled))
}

pub fn validate_and_wrap_wasm(wasm: &[u8], source: &str) -> Result<CompiledScript> {
    ensure!(
        wasm.len() <= MAX_COMPILED_WASM_BYTES,
        "Compiled entity WASM exceeds 256 KiB"
    );
    let module = Module::new(shared_engine(), wasm).context("Invalid metered entity WASM")?;
    for import in module.imports() {
        let m = import.module();
        let n = import.name();
        match import.ty() {
            ExternType::Func(_) => {
                let allowed_entity = m == "entity"
                    && matches!(
                        n,
                        "get"
                            | "number"
                            | "boolean"
                            | "stringLength"
                            | "stringCopy"
                            | "make"
                            | "set"
                            | "call"
                            | "budget"
                    );
                let allowed_env = m == "env" && matches!(n, "abort" | "seed" | "trace");
                ensure!(
                    allowed_entity || allowed_env,
                    "Unsupported entity import: {m}.{n}"
                );
            }
            ExternType::Memory(mem_ty) => {
                ensure!(
                    m == "env"
                        && n == "memory"
                        && !mem_ty.is_64()
                        && mem_ty.minimum() >= 1
                        && mem_ty.maximum() == Some(64),
                    "Invalid entity WASM memory import"
                );
            }
            _ => bail!("Unsupported entity import: {m}.{n}"),
        }
    }
    let sections = parse_custom_sections(wasm)?;
    let initial_pages = sections
        .get(MEMORY_PAGES_SECTION)
        .filter(|b| b.len() == 1)
        .map(|b| u32::from(b[0]))
        .filter(|&p| (1..=64).contains(&p))
        .context("Invalid entity WASM memory layout")?;
    let policy_bytes = sections
        .get(INSTANCE_POLICY_SECTION)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let flags = if policy_bytes.len() == 2 && policy_bytes[0] == 1 {
        policy_bytes[1]
    } else {
        0
    };
    let policy = InstancePolicy {
        explicit_start: (flags & 1) != 0,
        resettable: flags == 3,
    };
    Ok(CompiledScript {
        module,
        initial_pages,
        policy,
        code_sha256: Sha256::digest(source.as_bytes()).into(),
    })
}

fn parse_custom_sections(wasm: &[u8]) -> Result<HashMap<String, Vec<u8>>> {
    ensure!(
        wasm.len() >= 8 && &wasm[..4] == b"\0asm",
        "Invalid WASM header"
    );
    let mut cursor = 8_usize;
    let mut sections = HashMap::new();
    while cursor < wasm.len() {
        let id = wasm[cursor];
        cursor += 1;
        let len = read_leb_u32(wasm, &mut cursor)? as usize;
        ensure!(cursor + len <= wasm.len(), "Truncated WASM section");
        let section = &wasm[cursor..cursor + len];
        cursor += len;
        if id == 0 {
            let mut inner = 0_usize;
            let name_len = read_leb_u32(section, &mut inner)? as usize;
            ensure!(
                inner + name_len <= section.len(),
                "Truncated WASM custom section name"
            );
            if let Ok(name) = std::str::from_utf8(&section[inner..inner + name_len]) {
                sections.insert(name.to_owned(), section[inner + name_len..].to_vec());
            }
        }
    }
    Ok(sections)
}

fn read_leb_u32(bytes: &[u8], cursor: &mut usize) -> Result<u32> {
    let mut value = 0_u32;
    let mut shift = 0_u32;
    for _ in 0..5 {
        ensure!(*cursor < bytes.len(), "Unexpected EOF reading LEB128");
        let b = bytes[*cursor];
        *cursor += 1;
        value |= u32::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Ok(value);
        }
        shift += 7;
    }
    bail!("Malformed LEB128 u32");
}

fn decode_base64(input: &str) -> Result<Vec<u8>> {
    fn val(b: u8) -> Result<u8> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => bail!("Invalid base64 byte: {b}"),
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    ensure!(clean.len().is_multiple_of(4), "Invalid base64 length");
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.as_chunks::<4>().0 {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_valid_assemblyscript_and_reports_syntax_errors() {
        let compiled = compile_entity_script(
            r#"
            self.state.setNumber("ticks", self.state.getNumber("ticks") + 1);
            self.applyForce([0, 10, 0]);
            "#,
        )
        .expect("valid script should compile");
        assert!(compiled.initial_pages >= 1 && compiled.initial_pages <= 64);
        assert!(compiled.policy.explicit_start);

        let err = compile_entity_script("this is not valid code !!!")
            .err()
            .expect("syntax error must fail");
        assert!(!err.to_string().is_empty());
    }
}
