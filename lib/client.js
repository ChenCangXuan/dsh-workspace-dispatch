/**
 * dsh-workspace-dispatch —— 浏览器半侧：会话头部「复制会话 ID」按钮。
 *
 * 唯一职责：把当前会话 ID 一键送进剪贴板，便于用户手写
 * 「做完 X 就回复 session-xxxx」交给别的会话（配合 host 半侧的
 * session_dispatch / session_message）。
 *
 * 挂载点：conversation.session.header.actions（标题右侧动作区，order 0，
 * 落在 agent-preset(-10) 与 subagent-catalog(10) 之间）。
 *
 * 三条硬约束（踩过的坑，勿改）：
 *   1. 注册 id 必须等于包名——client-modules 用包名做启动图 row id，
 *      写成别的名字会判「loaded without registering」并重跑本 bundle，
 *      撞出 duplicate factory registration，整个 web boot 失败、应用起不来。
 *   2. apply 层必须整段 try/catch——前端 boot 审计要求每个 entry 都 active，
 *      任何一次抛错都会从「按钮不见了」放大成「页面打不开」。
 *   3. 只用 React.createElement，不用 react/jsx-runtime 的 jsx()。
 *      jsx(type, props, key) 的第三个参数永远是 key，子元素必须放在
 *      props.children 里；写成 jsx(tag, props, child) 会把子元素当 key 丢掉，
 *      渲染出空标签——按钮注册成功、active 为 true，界面上一个像素都没有。
 *      createElement(type, props, ...children) 不存在这个歧义。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workspace-dispatch',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    /** 兼容 require('react') 返回 CJS 命名空间或 ESM default 包装两种形态。 */
    const h = React.createElement ?? React.default?.createElement;

    /** 与上面的注册 id 一致；style 标签用它打标，HMR 才能按 row id 回收。 */
    const MODULE_ID = 'dsh-workspace-dispatch';
    /** locale 命名空间，与包名解耦。 */
    const NS = 'workspace-tools-ui';

    const zh = {
      copySessionId: '复制当前会话 ID',
      copyShort: '复制 ID',
      copySessionIdHint: '复制后可粘进别的会话，例如：做完 X 后回复 <会话ID>',
      copied: '已复制',
      copyFailed: '复制失败',
    };
    const en = {
      copySessionId: 'Copy this Session ID',
      copyShort: 'Copy ID',
      copySessionIdHint: 'Paste it into another Session, e.g. "when done, reply to <session id>"',
      copied: 'Copied',
      copyFailed: 'Failed',
    };

    const CSS = `
.ws-id-copy{box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;margin:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:22px;white-space:nowrap;cursor:pointer;transition:background 120ms ease,color 120ms ease}
.ws-id-copy:hover{background:rgba(127,127,127,.14);color:var(--dsw-alias-label-primary)}
.ws-id-copy:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ws-id-copy[data-state="copied"]{color:var(--dsw-alias-state-success-primary)}
.ws-id-copy[data-state="failed"]{color:var(--dsw-alias-state-error-primary)}
.ws-id-copy svg{display:block;flex:none;pointer-events:none}
`;

    function installStyle() {
      if (typeof document === 'undefined') return () => {};
      const tagId = `${MODULE_ID}/ui.css`;
      const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`);
      if (existing !== null) return () => existing.remove();

      const style = document.createElement('style');
      // data-plugin 必须等于启动图 row id（包名）：client-modules 的
      // claimStyles/removeOwnedStyles 按 row id 打标与回收。
      style.dataset.plugin = MODULE_ID;
      style.dataset.pluginCss = tagId;
      style.textContent = CSS;
      document.head.append(style);
      return () => style.remove();
    }

    /** 剪贴板：优先异步 API（127.0.0.1 属安全上下文），失败退到选区复制。 */
    async function copyText(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        /* 落到下面的兜底 */
      }
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
      } catch {
        return false;
      }
    }

    const SVG_BASE = {
      width: 13,
      height: 13,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': true,
      stroke: 'currentColor',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    };

    function CopyIdIcon() {
      return h(
        'svg',
        { ...SVG_BASE, strokeWidth: 1.5 },
        h('rect', { key: 'r', x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.6 }),
        h('path', {
          key: 'p',
          d: 'M10.5 5.5v-1.6A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6',
        }),
      );
    }

    function CheckIcon() {
      return h(
        'svg',
        { ...SVG_BASE, strokeWidth: 1.8 },
        h('path', { key: 'p', d: 'M3.5 8.5 6.5 11.5 12.5 5' }),
      );
    }

    /**
     * 一次性自检：确认本按钮真的进了 DOM 且有像素尺寸。
     * 只写一次 localStorage（键 dsh-workspace-dispatch:probe），用于事后从磁盘核对
     * 「注册成功」之外的真实渲染结果——Slots 的 active 证明不了可见。
     */
    function probeRendered(node) {
      try {
        const key = 'dsh-workspace-dispatch:probe';
        if (window.localStorage.getItem(key) !== null) return;
        const rect = node.getBoundingClientRect();
        window.localStorage.setItem(
          key,
          JSON.stringify({
            at: new Date().toISOString(),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            text: node.textContent,
          }),
        );
      } catch {
        /* 自检失败不影响按钮本身 */
      }
    }

    /**
     * 一次性自检（缺失分支）：记录 cell 拿到的 props 键名。
     * 如果按钮「注册成功但界面没有」，这条记录能直接区分
     * 「sessionId 没传进来」与「组件渲染成空盒子」两种原因。
     */
    function probeMissingProps(props) {
      try {
        const key = 'dsh-workspace-dispatch:probe-missing';
        if (window.localStorage.getItem(key) !== null) return;
        window.localStorage.setItem(
          key,
          JSON.stringify({ at: new Date().toISOString(), keys: Object.keys(props ?? {}) }),
        );
      } catch {
        /* 自检失败不影响其它 cell */
      }
    }

    function CopySessionIdButton(props) {
      const { sessionId, t } = props;
      const [state, setState] = React.useState('idle');
      const buttonRef = React.useRef(null);

      React.useEffect(() => {
        if (buttonRef.current !== null) probeRendered(buttonRef.current);
      }, []);

      React.useEffect(() => {
        if (state === 'idle') return undefined;
        const timer = setTimeout(() => setState('idle'), 1600);
        return () => clearTimeout(timer);
      }, [state]);

      const id = String(sessionId);
      const text = state === 'copied' ? t.copied : state === 'failed' ? t.copyFailed : t.copyShort;
      const label = `${t.copySessionId} · ${id}`;

      return h(
        'button',
        {
          type: 'button',
          className: 'ws-id-copy',
          ref: buttonRef,
          'data-state': state,
          title: `${label}\n${t.copySessionIdHint}`,
          'aria-label': label,
          onClick: async () => {
            const ok = await copyText(id);
            if (ok) {
              setState('copied');
              return;
            }
            setState('failed');
            // 剪贴板彻底不可用时，唯一还能把字符串交到用户手里的方式。
            try {
              window.prompt(t.copySessionId, id);
            } catch {
              /* 被浏览器拦掉就算了 */
            }
          },
        },
        h(state === 'copied' ? CheckIcon : CopyIdIcon, { key: 'icon' }),
        h('span', { key: 'text' }, text),
      );
    }

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      try {
        mount(ctx);
      } catch (error) {
        console.error(
          '[dsh-workspace-dispatch] 会话 ID 按钮挂载失败，本次界面上不会有这个按钮；其余功能不受影响。请把下面的错误一并反馈。',
          error,
        );
      }
    }

    /**
     * 把翻译函数包成属性字典：读 t.xxx 时现取当前语言的值。
     * 用 getter 而不是快照，语言切换后下一次渲染自然拿到新文案。
     */
    function makeDict(translate, reference) {
      const dict = {};
      for (const key of Object.keys(reference)) {
        Object.defineProperty(dict, key, {
          enumerable: true,
          get: () => translate(key),
        });
      }
      return dict;
    }

    function mount(ctx) {
      ctx.effect(() => installStyle(), 'workspace-tools-ui: styles');

      // locale 服务缺失时退回英文常量，按钮仍然可用。
      let t = makeDict((key) => en[key] ?? key, en);
      try {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'workspace-tools-ui: dictionaries');
        const translate = ctx.locale.bind(NS);
        t = makeDict((key) => translate(key), en);
      } catch (error) {
        console.error('[dsh-workspace-dispatch] locale 不可用，按钮使用内置文案。', error);
      }

      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.actions',
            id: 'workspace-tools:copy-session-id',
            order: 0,
            locale: NS,
          },
          (props) => {
            const sessionId = props?.sessionId;
            if (sessionId === undefined || sessionId === null) {
              probeMissingProps(props);
              return null;
            }
            return h(CopySessionIdButton, { sessionId, t });
          },
        ),
      );
    }

    return Object.assign(module.exports, { apply, inject });
  },
});
