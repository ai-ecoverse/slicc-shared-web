import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, env, platform } from 'node:process';
import { connect } from '../harness/cdp.mjs';
import { flags, kill, start } from '../harness/chrome.mjs';
import { ownDisplay } from '../harness/display.mjs';

const [executable, version, out] = argv.slice(2);
mkdirSync(out, { recursive: true });

const unsafe = '--enable-unsafe-swiftshader';
const combos = [
  ['today', 'headed', [unsafe]],
  ['headless-today', 'headless', []],
  ['headed-no-flag', 'headed', []],
  [
    'angle-swiftshader-webgl',
    'headed',
    ['--use-gl=angle', '--use-angle=swiftshader-webgl', unsafe],
  ],
  ['angle-swiftshader', 'headed', ['--use-gl=angle', '--use-angle=swiftshader']],
  ['angle-swiftshader-unsafe', 'headed', ['--use-gl=angle', '--use-angle=swiftshader', unsafe]],
  ['use-angle-swiftshader-unsafe', 'headed', ['--use-angle=swiftshader', unsafe]],
  ['angle-gl', 'headed', ['--use-gl=angle', '--use-angle=gl']],
  ['angle-gl-unsafe', 'headed', ['--use-gl=angle', '--use-angle=gl', unsafe]],
  ['angle-gl-egl-unsafe', 'headed', ['--use-gl=angle', '--use-angle=gl-egl', unsafe]],
  [
    'angle-vulkan-unsafe',
    'headed',
    ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', unsafe],
  ],
  [
    'angle-vulkan-swiftshader-unsafe',
    'headed',
    [
      '--use-gl=angle',
      '--use-angle=vulkan',
      '--use-vulkan=swiftshader',
      '--enable-features=Vulkan',
      unsafe,
    ],
  ],
  ['use-gl-egl-unsafe', 'headed', ['--use-gl=egl', unsafe]],
  ['disable-gpu-unsafe', 'headed', ['--disable-gpu', unsafe]],
  ['reference-ignore-gpu-blocklist', 'headed', ['--ignore-gpu-blocklist', unsafe]],
];

const probe = `(() => {
  const out = {};
  for (const kind of ['webgl2', 'webgl']) {
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 4;
    let error = null;
    canvas.addEventListener('webglcontextcreationerror', (event) => { error = event.statusMessage; });
    let gl = null;
    try { gl = canvas.getContext(kind); } catch (thrown) { error = String(thrown); }
    const result = { ok: Boolean(gl), error };
    if (gl) {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      result.vendor = info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : null;
      result.renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
      result.version = gl.getParameter(gl.VERSION);
      result.parallel = Boolean(gl.getExtension('KHR_parallel_shader_compile'));
      if (kind === 'webgl2') {
        const shader = (type, source) => {
          const made = gl.createShader(type);
          gl.shaderSource(made, source);
          gl.compileShader(made);
          return made;
        };
        const program = gl.createProgram();
        gl.attachShader(program, shader(gl.VERTEX_SHADER, '#version 300 es\\nvoid main(){gl_Position=vec4(0.0,0.0,0.0,1.0);gl_PointSize=8.0;}'));
        gl.attachShader(program, shader(gl.FRAGMENT_SHADER, '#version 300 es\\nprecision mediump float;out vec4 o;void main(){o=vec4(1.0,0.0,0.0,1.0);}'));
        gl.linkProgram(program);
        result.linked = gl.getProgramParameter(program, gl.LINK_STATUS);
        gl.useProgram(program);
        gl.clearColor(0, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.POINTS, 0, 1);
        const pixel = new Uint8Array(4);
        gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        result.pixel = [...pixel];
      }
      result.lost = gl.isContextLost();
    }
    out[kind] = result;
  }
  const caveat = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
  out.webgl2NoCaveat = Boolean(caveat);
  return out;
})()`;

const gpuPage = `(() => {
  const root = document.querySelector('info-view')?.shadowRoot;
  if (!root) return document.body.innerText;
  return [...root.children].map((element) => element.innerText ?? element.textContent).join('\\n');
})()`;

const interesting =
  /gpu|webgl|blocklist|angle|swiftshader|vulkan|vk|egl|glx|mesa|dri|libgl|gles|context|display|ozone|x11/i;

function gpuProcesses(pid) {
  let text = '';
  try {
    text = execFileSync('ps', ['-eo', 'pid=,pgid=,args='], {
      encoding: 'utf8',
      maxBuffer: 1 << 26,
    });
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.includes('--type=gpu-process'))
    .filter((line) => line.trim().split(/\s+/)[1] === String(pid))
    .map((line) =>
      line
        .split(/\s+/)
        .filter((part) =>
          /^--(use-|enable-unsafe|ignore-gpu|disable-gpu|gpu-launcher|headless|enable-features|disable-features|ozone|render-node|type=)/.test(
            part
          )
        )
        .join(' ')
    );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate(cdp, sessionId, expression) {
  const { result, exceptionDetails } = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
    20000
  );
  if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails).slice(0, 500));
  return result.value;
}

async function openTab(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function one([name, mode, extra]) {
  const profile = mkdtempSync(join(tmpdir(), 'slicc-probe-'));
  const screen =
    mode === 'headed' && platform === 'linux'
      ? await ownDisplay(env)
      : { env, close: async () => {} };
  const args = [
    ...(mode === 'headless' ? ['--headless=new'] : []),
    ...flags,
    ...extra,
    `--user-data-dir=${profile}`,
    'about:blank',
  ];
  const record = {
    version,
    combo: name,
    mode,
    args: extra,
    display: screen.env.DISPLAY ?? null,
    gpuProcess: [],
  };
  let child = null;
  let stderr = null;
  try {
    const started = await start(profile, args, executable, screen.env);
    child = started.child;
    stderr = started.stderr;
    const cdp = await connect(started.url, { exited: started.exited });
    const page = await openTab(cdp, 'about:blank');
    await sleep(1500);
    record.result = await evaluate(cdp, page, probe);
    await sleep(500);
    const info = await cdp
      .send('SystemInfo.getInfo', {}, undefined, 20000)
      .catch((error) => ({ error: error.message }));
    record.featureStatus = info.gpu?.featureStatus ?? null;
    record.aux = info.gpu?.auxAttributes ?? null;
    record.devices = info.gpu?.devices ?? null;
    record.workarounds = info.gpu?.driverBugWorkarounds ?? null;
    record.processes = await cdp
      .send('SystemInfo.getProcessInfo', {}, undefined, 20000)
      .then(({ processInfo }) => processInfo.map(({ type, id }) => `${type}:${id}`))
      .catch((error) => [error.message]);
    record.gpuProcess = gpuProcesses(child.pid);
    const gpu = await openTab(cdp, 'chrome://gpu');
    await sleep(3000);
    const text = await evaluate(cdp, gpu, gpuPage).catch((error) => `unread: ${error.message}`);
    writeFileSync(join(out, `${version}-${name}-chrome-gpu.txt`), String(text));
    const lines = String(text).split('\n');
    const pick = (heading, count) => {
      const at = lines.findIndex((line) => line.trim().startsWith(heading));
      return at < 0
        ? []
        : lines
            .slice(at, at + count)
            .map((line) => line.trim())
            .filter(Boolean);
    };
    record.gpuPageStatus = pick('Graphics Feature Status', 16);
    record.gpuPageProblems = pick('Problems Detected', 12);
    const keys =
      /^(GL_RENDERER|GL_VENDOR|GL_VERSION|GL implementation parts|Display type|GPU process crash count|Sandboxed|Software rendering|Disabled Features|GPU0|Optimus|AMD switchable|Driver vendor|Driver version|Direct rendering version|Reset notification strategy|Ozone platform|Vulkan|WebGL2|WebGL|WebGPU|OpenGL|Compositing)/;
    record.gpuPageKeys = lines
      .map((line) => line.trim())
      .filter((line) => keys.test(line))
      .slice(0, 40);
    record.gpuPageLogMessages = pick('Log Messages', 30);
    record.gpuPageLog = lines
      .filter((line) =>
        /GpuProcessHost|GPU process|gpu_process|fall ?back|blocklist|SwiftShader|crash/i.test(line)
      )
      .slice(0, 20)
      .map((line) => line.trim());
    await cdp.send('Browser.close').catch(() => {});
    cdp.close();
  } catch (error) {
    record.error = error.message.slice(0, 2000);
  } finally {
    await sleep(500);
    if (child) kill(child);
    await screen.close();
    const said = stderr ? stderr.tail(200) : [];
    writeFileSync(join(out, `${version}-${name}-stderr.log`), said.join('\n'));
    record.stderr = said
      .filter((line) => interesting.test(line))
      .slice(0, 40)
      .map((line) => line.slice(0, 300));
    rmSync(profile, { recursive: true, force: true });
  }
  return record;
}

const results = [];
const only = env.PROBE_ONLY ? env.PROBE_ONLY.split(',') : null;
for (const combo of combos.filter(([name]) => !only || only.includes(name))) {
  const record = await one(combo);
  results.push(record);
  const webgl2 = record.result?.webgl2;
  console.log(
    `${version} ${record.combo}: webgl2=${webgl2?.ok ?? 'n/a'} renderer=${webgl2?.renderer ?? record.result?.webgl?.renderer ?? 'n/a'} pixel=${webgl2?.pixel ?? ''} status.webgl2=${record.featureStatus?.webgl2 ?? 'n/a'} gpu=${record.gpuProcess.length}${record.error ? ` error=${record.error.split('\n')[0]}` : ''}`
  );
}
writeFileSync(join(out, `${version}.json`), `${JSON.stringify(results, null, 2)}\n`);
