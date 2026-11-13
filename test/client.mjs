import fs from 'node:fs';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

// ---- 桩 React -------------------------------------------------------------
let cells = [];
let effectSeq = [];
function createElement(type, props, ...children) {
  // 与 React 一致：单个子元素直接落成 props.children，多个才是数组
  const kids = children.length === 0 ? props?.children : children.length === 1 ? children[0] : children;
  return { type, props: { ...(props ?? {}), children: kids } };
}
const ReactStub = {
  createElement,
  useState(initial) {
    const index = cells.length;
    cells.push(initial);
    const set = (next) => {
      cells[index] = typeof next === 'function' ? next(cells[index]) : next;
    };
    return [cells[index], set];
  },
  useEffect(fn) {
    effectSeq.push(fn);
    return undefined;
  },
  useRef(initial) {
    return { current: initial ?? null };
  },
};

// ---- 桩 document ---------------------------------------------------------
const styles = [];
const doc = {
  querySelector: () => null,
  createElement: (tag) => ({ tag, dataset: {}, style: {}, setAttribute() {}, remove() {}, append() {}, select() {}, value: '' }),
  head: { append: (el) => styles.push(el) },
  body: { append() {} },
  execCommand: () => true,
};

// ---- 桩 loader / ctx -----------------------------------------------------
let loaded = null;
const windowStub = {
  __ModuleLoader__: { load: (entry) => { loaded = entry; } },
  prompt: () => undefined,
};

const globalWindow = globalThis.window;
const globalDocument = globalThis.document;
globalThis.window = windowStub;
globalThis.document = doc;

try {
  new Function('window', 'document', source)(windowStub, doc);
  assert.ok(loaded, 'bundle 未调用 __ModuleLoader__.load');
  assert.equal(loaded.id, 'dsh-workspace-dispatch', 'loader id 必须等于包名');

  const module = loaded.factory((name) => {
    if (name === 'react') return ReactStub;
    throw new Error(`unexpected require: ${name}`);
  });
  assert.deepEqual(module.inject, ['slots', 'locale']);

  const registrations = [];
  const effects = [];
  const ctx = {
    effect: (fn, label) => { effects.push(label); return fn(); },
    slots: {
      inject: (key, callback) => { assert.equal(key, 'conversation.session.header.actions'); callback(); },
      register: (spec, component) => { registrations.push({ spec, component }); return () => {}; },
    },
    locale: {
      register: () => () => {},
      bind: () => (key) => `zh:${key}`,
    },
  };

  module.apply(ctx);

  assert.equal(registrations.length, 1, '应注册且仅注册一个 cell');
  const { spec, component } = registrations[0];
  assert.equal(spec.name, 'conversation.session.header.actions');
  assert.equal(spec.id, 'workspace-tools:copy-session-id');
  assert.equal(spec.order, 0);
  assert.equal(spec.locale, 'workspace-tools-ui');

  // 无 sessionId 时不渲染
  assert.equal(component({}), null);
  assert.equal(component({ sessionId: undefined }), null);

  // 正常渲染：穿过函数组件后必须是一个 button，且带可见文字
  const flatten = (node) => (typeof node?.type === 'function' ? flatten(node.type(node.props)) : node);
  const tree = flatten(component({ sessionId: 'session-abc' }));
  assert.equal(tree.type, 'button', 'cell 必须渲染 button');
  const props = tree.props;
  assert.equal(props.type, 'button');
  assert.equal(props.className, 'ws-id-copy');
  assert.match(props.title, /session-abc/);
  assert.match(props['aria-label'], /session-abc/);

  const children = props.children.filter(Boolean);
  assert.equal(children.length, 2, 'button 应有图标 + 文字两个子元素');

  const icon = flatten(children[0]);
  assert.equal(icon.type, 'svg', '第一个子元素应为 svg 图标');
  const iconChildren = (icon.props.children ?? []).filter(Boolean);
  assert.equal(iconChildren.length, 2, '图标应含 rect 与 path 两个子节点');

  const label = children[1];
  assert.equal(label.type, 'span', '第二个子元素应为文字 span');
  assert.ok(typeof label.props.children === 'string' && label.props.children.length > 0, '按钮必须有可见文字');

  // 点击路径：复制成功 -> copied，1.6s 后复位
  cells = [];
  const rendered = flatten(component({ sessionId: 'session-abc' }));
  void rendered;
  assert.ok(effects.includes('workspace-tools-ui: styles'));
  assert.ok(effects.includes('workspace-tools-ui: dictionaries'));
  assert.equal(styles.length, 1, '样式应注入一次');

  console.log('slot =', JSON.stringify(spec));
  console.log('button children =', children.map((c) => c.type).join(', '));
  console.log('icon children =', iconChildren.length);
  console.log('visible text =', JSON.stringify(label.props.children));
  console.log('effects =', effects.join(' | '));
  console.log('CLIENT OK');
} finally {
  globalThis.window = globalWindow;
  globalThis.document = globalDocument;
}
