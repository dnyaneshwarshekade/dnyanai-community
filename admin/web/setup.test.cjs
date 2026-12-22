const test = require('node:test');
const assert = require('node:assert/strict');
const {JSDOM} = require('jsdom');
const React = require('react');
const ts = require('typescript');
const fs = require('node:fs');

test('guided setup submits only the displayed settings and refreshes its revision', async () => {
  const dom = new JSDOM('<main></main>');
  global.window = dom.window;
  global.document = dom.window.document;
  global.FormData = dom.window.FormData;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const {createRoot} = require('react-dom/client');
  const root = createRoot(document.querySelector('main'));
  const settings = {revision:'first', defaultProject:'example', projects:{example:'/work'}, timeZone:'UTC',
    triggerWords:['test'], maxConcurrent:1, tools:{t3:false}};
  const saves = [];
  const api = async (path, opts) => {
    assert.equal(path, '/api/setup');
    if (!opts) return {...settings};
    assert.equal(opts.method, 'PUT');
    saves.push(opts.body);
    settings.revision = 'updated';
    return {ok:true};
  };
  const {outputText} = ts.transpileModule(fs.readFileSync('views/Setup.tsx','utf8'), {
    compilerOptions:{jsx:ts.JsxEmit.ReactJSX, module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}
  });
  const mod = {};
  new Function('exports','require',outputText)(mod, name => name === '@/lib/api' ? {api} :
    name === '@/components/ui' ? {Panel:'section', Body:'div'} : require(name));
  try {
    await React.act(async () => root.render(React.createElement(mod.default)));
    document.querySelector('[name=words]').value = 'hey, assistant';
    for (let i=0;i<2;i++) await React.act(async () => document.querySelector('button').click());
    assert.deepEqual(saves[0], {revision:'first',defaultProject:'example',path:'/work',timeZone:'UTC',
      triggerWords:['hey','assistant'],maxConcurrent:1});
    assert.equal(saves[1].revision, 'updated');
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});
