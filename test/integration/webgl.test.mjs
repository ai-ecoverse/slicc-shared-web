import assert from 'node:assert/strict';
import { platform } from 'node:process';
import { after, test } from 'node:test';
import { headlessByDefault, launch } from '@ai-ecoverse/slicc-shared-web/harness';

const draw = () => {
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 4;
  const gl = canvas.getContext('webgl2');
  if (!gl) return null;
  const shader = (type, source) => {
    const made = gl.createShader(type);
    gl.shaderSource(made, source);
    gl.compileShader(made);
    return made;
  };
  const program = gl.createProgram();
  gl.attachShader(
    program,
    shader(
      gl.VERTEX_SHADER,
      '#version 300 es\nvoid main(){gl_Position=vec4(0.0,0.0,0.0,1.0);gl_PointSize=8.0;}'
    )
  );
  gl.attachShader(
    program,
    shader(
      gl.FRAGMENT_SHADER,
      '#version 300 es\nprecision mediump float;out vec4 o;void main(){o=vec4(1.0,0.0,0.0,1.0);}'
    )
  );
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.clearColor(0, 1, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.POINTS, 0, 1);
  const pixel = new Uint8Array(4);
  gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    linked: gl.getProgramParameter(program, gl.LINK_STATUS),
    pixel: [...pixel],
    renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null,
  };
};

const modes = headlessByDefault() ? [true] : [false, true];
const browsers = await Promise.all(
  modes.map((headless) =>
    launch({
      roots: [['/', 'test/integration/page/']],
      headless,
      name: headless ? 'headless' : 'headed',
    })
  )
);
after(() => Promise.all(browsers.map((chrome) => chrome.close())));

for (const [index, headless] of modes.entries()) {
  const mode = headless ? 'headless' : 'headed';
  const chrome = browsers[index];

  test(`a ${mode} Chrome gets a WebGL2 context that compiles, links and draws`, async (t) => {
    const page = await chrome.page(t);
    await page.goto('/');
    const drawn = await page.evaluate(draw);
    assert.ok(drawn, `getContext('webgl2') returned null in ${mode} Chrome on ${platform}`);
    assert.equal(drawn.linked, true);
    assert.deepEqual(drawn.pixel, [255, 0, 0, 255]);
    t.diagnostic(`renderer: ${drawn.renderer}`);
    assert.deepEqual(page.errors, []);
  });
}
