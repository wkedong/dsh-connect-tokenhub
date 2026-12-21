/**
 * dsh-connect-tokenhub 的设置页（settings.section）。
 *
 * 提供四块内容：API Key、腾讯云凭据（可选，用于读取账号免费额度）、
 * 模型与免费额度列表、真实对话连通性测试。所有数据来自
 * /plugins/dsh-connect-tokenhub/api/* 的只读路由。
 */
window.__ModuleLoader__.load({
  id: 'dsh-connect-tokenhub',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const ROUTE = '/plugins/dsh-connect-tokenhub/api';

    function apiUrl(path) {
      const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : '/';
      try {
        return new URL(`${ROUTE}${path}`, base).href;
      } catch {
        return `${ROUTE}${path}`;
      }
    }

    async function callApi(path, body) {
      const response = await fetch(apiUrl(path), {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (payload === null || typeof payload !== 'object') {
        throw new Error(`HTTP ${response.status}（响应不是 JSON）`);
      }
      return payload;
    }

    function formatTime(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未获取';
      try {
        return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
      } catch {
        return '未获取';
      }
    }

    function formatNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
      return value.toLocaleString('zh-CN');
    }

    function Badge({ tone = 'neutral', children }) {
      const palette = {
        neutral: { bg: 'var(--dsh-c-bg-3, rgba(127,127,127,.14))', fg: 'var(--dsh-c-fg-2, inherit)' },
        ok: { bg: 'rgba(48,164,108,.16)', fg: '#1f8f5f' },
        warn: { bg: 'rgba(214,158,46,.18)', fg: '#a8741a' },
        bad: { bg: 'rgba(214,69,69,.14)', fg: '#c0392b' },
        info: { bg: 'rgba(66,133,244,.14)', fg: '#2b6cd4' },
      };
      const style = palette[tone] ?? palette.neutral;
      return h('span', {
        style: {
          display: 'inline-block', padding: '1px 8px', borderRadius: 999,
          fontSize: 12, lineHeight: '18px', background: style.bg, color: style.fg,
          whiteSpace: 'nowrap',
        },
      }, children);
    }

    function Field({ label, hint, type = 'text', value, onChange, placeholder, width = '100%' }) {
      return h('label', { style: { display: 'block', marginBottom: 10 } },
        h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 4 } }, label),
        h('input', {
          type,
          value,
          placeholder,
          onChange: (event) => onChange(event.target.value),
          spellCheck: false,
          autoComplete: 'off',
          style: {
            width, boxSizing: 'border-box', padding: '6px 10px', fontSize: 13,
            borderRadius: 8, border: '1px solid var(--dsh-c-border, rgba(127,127,127,.35))',
            background: 'var(--dsh-c-bg-1, transparent)', color: 'inherit', outline: 'none',
          },
        }),
        hint ? h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 3 } }, hint) : null,
      );
    }

    function Button({ children, onClick, disabled, kind = 'default' }) {
      const base = {
        padding: '5px 14px', fontSize: 13, borderRadius: 8, cursor: disabled ? 'default' : 'pointer',
        border: '1px solid var(--dsh-c-border, rgba(127,127,127,.35))', background: 'transparent', color: 'inherit',
      };
      const primary = kind === 'primary'
        ? { background: 'var(--dsh-c-accent, #2b6cd4)', borderColor: 'transparent', color: '#fff' }
        : {};
      const danger = kind === 'danger' ? { color: '#c0392b' } : {};
      return h('button', {
        onClick, disabled,
        style: { ...base, ...primary, ...danger, opacity: disabled ? 0.5 : 1 },
      }, children);
    }

    function TokenHubCard() {
      const [status, setStatus] = React.useState(null);
      const [error, setError] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [apiKeyDraft, setApiKeyDraft] = React.useState('');
      const [secretIdDraft, setSecretIdDraft] = React.useState('');
      const [secretKeyDraft, setSecretKeyDraft] = React.useState('');
      const [regionDraft, setRegionDraft] = React.useState('');
      const [query, setQuery] = React.useState('');
      const [filter, setFilter] = React.useState('all');
      const [testModel, setTestModel] = React.useState('');
      const [testResult, setTestResult] = React.useState(null);

      const refresh = React.useCallback(async () => {
        try {
          const next = await callApi('/status');
          setStatus(next);
          setError(next.ok === false ? (next.error ?? '未知错误') : '');
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }, []);

      React.useEffect(() => { void refresh(); }, [refresh]);

      const act = React.useCallback(async (label, path, body) => {
        setBusy(label);
        setError('');
        try {
          const next = await callApi(path, body ?? {});
          if (next.ok === false) setError(next.error ?? '未知错误');
          else setStatus(next);
          return next;
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
          return null;
        } finally {
          setBusy('');
        }
      }, []);

      const models = status?.models ?? [];
      const q = query.trim().toLowerCase();
      const visible = models.filter((m) => {
        if (m.status !== 'online') return false;
        if (filter === 'chat' && m.chat !== true) return false;
        if (filter === 'free-trial' && m.hasFreeTrial !== true) return false;
        if (filter === 'free-available' && m.freeQuotaAvailable !== true) return false;
        if (q !== '' && !(`${m.id}`.toLowerCase().includes(q) || `${m.name}`.toLowerCase().includes(q))) return false;
        return true;
      });
      const chatModels = models.filter((m) => m.status === 'online' && m.chat === true);
      const counts = status?.counts ?? {};

      const cell = { padding: '6px 10px', fontSize: 12, borderBottom: '1px solid var(--dsh-c-border, rgba(127,127,127,.18))', textAlign: 'left', whiteSpace: 'nowrap' };
      const head = { ...cell, fontSize: 11, opacity: 0.7, position: 'sticky', top: 0, background: 'var(--dsh-c-bg-1, inherit)' };

      const testRow = (m) => {
        const quota = m.endpoint?.freeQuota;
        const trial = m.trial;
        const trialText = trial === null
          ? h(Badge, { tone: 'neutral' }, '无免费体验')
          : h(Badge, { tone: trial.source === 'official-rule' ? 'info' : 'ok' },
            `免费 ${formatNumber(trial.capacitySize)} ${trial.unit ?? ''}${trial.validityDays ? ` · ${trial.validityDays} 天` : ''}${trial.source === 'official-rule' ? '（官方规则）' : ''}`);
        // 实测状态优先：这是对当前 Key 真实可用的判定；接入点余量只在控制台激活过服务时才有。
        const probeTone = { ok: 'ok', exhausted: 'bad', 'not-enabled': 'warn', error: 'warn' };
        const probeLabel = { ok: '实测可用', exhausted: '免费额度已耗尽', 'not-enabled': '未开通（无免费包且未开后付费）', error: `探测失败${m.probe?.code ? `（${m.probe.code}）` : ''}` };
        const probeText = m.probe
          ? h(Badge, { tone: probeTone[m.probe.verdict] ?? 'neutral' }, probeLabel[m.probe.verdict] ?? m.probe.verdict)
          : h('span', { style: { fontSize: 12, opacity: 0.5 } }, '未实测');
        const quotaText = quota
          ? h(Badge, { tone: quota.available ? 'ok' : 'bad' },
            `余量 ${formatNumber(quota.remaining)} / ${formatNumber(quota.total)}${quota.expired ? ' · 已到期' : ''}`)
          : null;
        return h('tr', { key: m.id },
          h('td', { style: cell }, h('div', { style: { fontWeight: 600 } }, m.name), h('div', { style: { fontSize: 11, opacity: 0.6 } }, m.id)),
          h('td', { style: cell }, m.chat ? h(Badge, { tone: 'info' }, '对话') : h(Badge, { tone: 'neutral' }, '其他')),
          h('td', { style: cell }, formatNumber(m.contextLength)),
          h('td', { style: cell }, formatNumber(m.maxOutputTokens)),
          h('td', { style: cell }, trialText),
          h('td', { style: cell }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' } }, probeText, quotaText)),
          h('td', { style: cell }, m.chat
            ? h(Button, {
              onClick: () => { setTestModel(m.id); setTestResult(null); },
            }, '测试')
            : h('span', { style: { opacity: 0.4, fontSize: 12 } }, '-')),
        );
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 2px 24px', maxWidth: 980, margin: '0 auto' } },
        error ? h('div', { style: { padding: '8px 12px', borderRadius: 8, fontSize: 13, background: 'rgba(214,69,69,.12)', color: '#c0392b' } }, error) : null,

        h('section', null,
          h('h3', { style: { margin: '0 0 10px', fontSize: 15 } }, 'TokenHub API Key'),
          h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 10 } },
            '接口地址：', h('code', null, status?.baseURL ?? 'https://tokenhub.tencentmaas.com/v1'),
            '（模型目录与对话都走这个地址；Key 保存在本机 DSH 凭据库，不会写入配置文件）'),
          h('div', { style: { display: 'flex', gap: 10, alignItems: 'flex-start', flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 340px' } },
              h(Field, {
                label: status?.apiKey?.configured ? '新的 API Key（留空则保持现有 Key 不变）' : 'API Key（sk-…）',
                type: 'password',
                value: apiKeyDraft,
                onChange: setApiKeyDraft,
                placeholder: 'sk-…',
              })),
            h('div', { style: { display: 'flex', gap: 8, paddingTop: 20 } },
              h(Button, {
                kind: 'primary',
                disabled: busy !== '' || apiKeyDraft.trim() === '',
                onClick: async () => {
                  const next = await act('保存 API Key…', '/key', { apiKey: apiKeyDraft });
                  if (next?.ok !== false) setApiKeyDraft('');
                },
              }, '保存'),
              status?.apiKey?.configured
                ? h(Button, { disabled: busy !== '', kind: 'danger', onClick: async () => { await act('清除 API Key…', '/key/delete'); setApiKeyDraft(''); } }, '清除')
                : null)),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 2 } },
            status?.apiKey?.configured
              ? h(Badge, { tone: 'ok' }, `API Key 已保存${status.apiKey.source ? `（${status.apiKey.source}）` : ''}`)
              : h(Badge, { tone: 'warn' }, '未保存 API Key'),
            h(Button, { disabled: busy !== '' || !status?.apiKey?.configured, onClick: () => act('刷新模型目录…', '/refresh') }, '刷新模型目录'),
            h('span', { style: { fontSize: 12, opacity: 0.7 } },
              `目录更新于 ${formatTime(status?.catalog?.fetchedAt)} · 在线模型 ${counts.online ?? 0}（对话 ${counts.chatOnline ?? 0}）`),
            status?.runtime?.registered
              ? h(Badge, { tone: 'ok' }, `已接入模型选择器（${status.runtime.advertisedModels} 个）`)
              : h(Badge, { tone: 'neutral' }, '模型选择器未接入'),
            status?.catalog?.error ? h('span', { style: { fontSize: 12, color: '#c0392b' } }, status.catalog.error) : null),
        ),

        h('section', null,
          h('h3', { style: { margin: '0 0 4px', fontSize: 15 } }, '腾讯云凭据（可选）'),
          h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 10 } },
            '用于调用腾讯云 API（DescribeModelList / DescribeModelEndpointList）读取「平台免费体验规则」和「当前账号免费额度余量」。只在腾讯云控制台创建过 API Key、没有建子账号密钥时可以不填；模型目录与对话不依赖这两项。'),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 300px' } },
              h(Field, {
                label: status?.cloud?.secretId?.configured ? '新的 SecretId（留空则保持现有值）' : 'SecretId',
                value: secretIdDraft, onChange: setSecretIdDraft, placeholder: 'AKID…',
              })),
            h('div', { style: { flex: '1 1 300px' } },
              h(Field, {
                label: status?.cloud?.secretKey?.configured ? '新的 SecretKey（留空则保持现有值）' : 'SecretKey',
                type: 'password', value: secretKeyDraft, onChange: setSecretKeyDraft, placeholder: '密钥只存本机凭据库',
              })),
            h('div', { style: { flex: '0 1 180px' } },
              h(Field, {
                label: '地域 Region', value: regionDraft, onChange: setRegionDraft,
                placeholder: status?.cloud?.region ?? 'ap-guangzhou',
              }))),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            h(Button, {
              kind: 'primary',
              disabled: busy !== '' || (secretIdDraft.trim() === '' && secretKeyDraft.trim() === '' && regionDraft.trim() === ''),
              onClick: async () => {
                const next = await act('保存腾讯云凭据…', '/cloud', {
                  secretId: secretIdDraft, secretKey: secretKeyDraft, region: regionDraft,
                });
                if (next?.ok !== false) { setSecretIdDraft(''); setSecretKeyDraft(''); }
              },
            }, '保存并查询'),
            h(Button, { disabled: busy !== '', onClick: () => act('刷新免费额度…', '/quota/refresh') }, '刷新免费额度'),
            status?.cloud?.secretId?.configured || status?.cloud?.secretKey?.configured
              ? h(Button, { kind: 'danger', disabled: busy !== '', onClick: async () => { await act('清除腾讯云凭据…', '/cloud/delete'); setSecretIdDraft(''); setSecretKeyDraft(''); setRegionDraft(''); } }, '清除')
              : null,
            status?.cloud?.ready
              ? h(Badge, { tone: 'ok' }, `腾讯云凭据已保存（${status.cloud.region}）`)
              : h(Badge, { tone: 'warn' }, '未配置腾讯云凭据')),
          status?.cloud?.trialsError ? h('div', { style: { fontSize: 12, color: '#c0392b', marginTop: 6 } }, `平台免费体验查询失败：${status.cloud.trialsError}`) : null,
          status?.cloud?.endpointsError ? h('div', { style: { fontSize: 12, color: '#c0392b', marginTop: 4 } }, `账号免费额度查询失败：${status.cloud.endpointsError}`) : null,
          h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 8 } },
            `额度列更新于 ${formatTime(status?.cloud?.endpointsFetchedAt)}；免费体验列更新于 ${formatTime(status?.cloud?.trialsFetchedAt)}。免费额度 90 天内未领取会过期，以领取时控制台口径为准。`),
        ),

        h('section', null,
          h('h3', { style: { margin: '0 0 4px', fontSize: 15 } }, '额度耗尽自动降级'),
          h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 10 } },
            '当前模型免费额度耗尽（HTTP 402 / 免费额度已用尽）时，在该条回复尚未输出任何内容的前提下自动切换到备用模型继续，回复开头会注明切换。已有输出时不切换，避免前半段和后半段出自不同模型。切换后插件会自动刷新一次账号额度。'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            [['off', '关闭'], ['same-brand', '同品牌优先'], ['any-free', '任意有额度模型']].map(([key, label]) =>
              h(Button, {
                disabled: busy !== '',
                onClick: () => act('保存降级设置…', '/config', { autoFailover: key }),
              }, (status?.failover?.mode ?? 'same-brand') === key ? `● ${label}` : label)),
            status?.failover?.lastSwitch
              ? h('span', { style: { fontSize: 12, opacity: 0.7 } },
                `上次切换：${status.failover.lastSwitch.from} → ${status.failover.lastSwitch.to}（${formatTime(status.failover.lastSwitch.atMs)}）`)
              : null),
          h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 8 } },
            '「同品牌优先」会先挑同厂商的免费模型（如 Hy4 耗尽切 Hy4 系列），没有再跨品牌；配置腾讯云凭据后优先选账号额度仍有剩余的模型，没有额度数据时按目录盲切。'),
        ),

        h('section', null,
          h('h3', { style: { margin: '0 0 10px', fontSize: 15 } }, '侧边栏面板'),
          h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 10 } },
            '开启后左侧栏面板列表会出现「TokenHub」入口，点开是一个全屏页面（与设置页内容相同，带返回按钮）。默认关闭：该入口占用侧边栏的全局面板席位。'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            [['on', '显示'], ['off', '隐藏']].map(([key, label]) =>
              h(Button, {
                disabled: busy !== '',
                onClick: async () => {
                  const next = await act('更新侧边栏面板…', '/config', { sidebarPanel: key === 'on' });
                  if (next?.ok !== false) panelWantedStore.set(next?.sidebarPanelEnabled === true);
                },
              }, (status?.sidebarPanelEnabled === true ? 'on' : 'off') === key ? `● ${label}` : label)),
          ),
        ),

        h('section', null,
          h('h3', { style: { margin: '0 0 10px', fontSize: 15 } }, '模型与免费额度'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
            [['all', `全部在线 ${counts.online ?? 0}`], ['chat', `对话模型 ${counts.chatOnline ?? 0}`], ['free-trial', `有免费体验 ${counts.freeTrialOnline ?? 0}`], ['free-available', `实测可用 ${counts.usableChat ?? 0}`]].map(([key, label]) =>
              h(Button, { key, onClick: () => setFilter(key) }, filter === key ? `● ${label}` : label)),
            h('input', {
              value: query,
              onChange: (event) => setQuery(event.target.value),
              placeholder: '按名称或 ID 过滤…',
              spellCheck: false,
              style: { flex: '1 1 180px', minWidth: 160, padding: '5px 10px', fontSize: 13, borderRadius: 8, border: '1px solid var(--dsh-c-border, rgba(127,127,127,.35))', background: 'var(--dsh-c-bg-1, transparent)', color: 'inherit' },
            })),
          h('div', { style: { overflowX: 'auto', border: '1px solid var(--dsh-c-border, rgba(127,127,127,.25))', borderRadius: 10 } },
            h('table', { style: { borderCollapse: 'collapse', width: '100%' } },
              h('thead', null, h('tr', null,
                h('th', { style: head }, '模型'),
                h('th', { style: head }, '类型'),
                h('th', { style: head }, '上下文'),
                h('th', { style: head }, '最大输出'),
                h('th', { style: head }, '免费体验'),
                h('th', { style: head }, '实测状态 / 账号余量'),
                h('th', { style: head }, '测试'))),
              h('tbody', null,
                visible.length === 0
                  ? h('tr', null, h('td', { style: { ...cell, textAlign: 'center', opacity: 0.6 }, colSpan: 7 },
                    status?.apiKey?.configured ? '没有匹配的在线模型' : '请先保存 TokenHub API Key'))
                  : visible.map(testRow)))),
          h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 6 } },
            '免费体验列的「官方规则」表示来自官方文档的通用规则（语言/多模态理解模型各 100 万 Tokens、1 年），不代表当前账号剩余。实测状态来自对每个对话模型的一次 1-token 最小请求（每个模型消耗约 14 tokens）：「实测可用」= 免费额度有剩余或可自动领取；「已耗尽」= 402/401008。接入点余量（余量 X / Y）只在控制台「在线推理」激活过该模型服务后才有数据。'),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
            h(Button, {
              disabled: busy !== '' || !status?.apiKey?.configured || status?.probe?.running === true,
              onClick: () => act('实测全部对话模型…', '/probe'),
            }, status?.probe?.running ? '实测中…' : '实测全部对话模型'),
            h('span', { style: { fontSize: 12, opacity: 0.7 } },
              status?.probe?.atMs
                ? `上次实测 ${formatTime(status.probe.atMs)}：可用 ${status.probe.summary?.ok ?? 0} · 已耗尽 ${status.probe.summary?.exhausted ?? 0} · 未开通 ${status.probe.summary?.['not-enabled'] ?? 0} · 失败 ${status.probe.summary?.error ?? 0}`
                : '尚未实测（实测结果用于免费额度显示与自动降级选型）'),
            status?.probe?.summary
              ? h('span', { style: { fontSize: 12, opacity: 0.55 } }, `共 ${status.probe.summary.total} 个对话模型`)
              : null),
        ),

        h('section', null,
          h('h3', { style: { margin: '0 0 10px', fontSize: 15 } }, '连通性测试'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            h('select', {
              value: testModel,
              onChange: (event) => { setTestModel(event.target.value); setTestResult(null); },
              style: { padding: '5px 8px', fontSize: 13, borderRadius: 8, border: '1px solid var(--dsh-c-border, rgba(127,127,127,.35))', background: 'var(--dsh-c-bg-1, transparent)', color: 'inherit', maxWidth: 320 },
            },
              h('option', { value: '' }, chatModels.length === 0 ? '（没有在线对话模型）' : '选择模型…'),
              chatModels.map((m) => h('option', { key: m.id, value: m.id }, `${m.name}（${m.id}）`))),
            h(Button, {
              kind: 'primary',
              disabled: busy !== '' || testModel === '',
              onClick: async () => {
                setTestResult(null);
                const next = await act('发送测试对话…', '/test', { model: testModel });
                setTestResult(next);
              },
            }, '发送「OK」'),
            testResult
              ? h('span', { style: { fontSize: 12, opacity: 0.75 } },
                testResult.ok ? `成功（${testResult.elapsedMs} ms${testResult.usage ? `，输出 ${testResult.usage.outputTokens ?? '?'} tokens` : ''}）` : `失败（${testResult.elapsedMs ?? '?'} ms）`)
              : null),
          testResult
            ? h('div', { style: { marginTop: 8, fontSize: 13, padding: '8px 12px', borderRadius: 8, background: 'var(--dsh-c-bg-3, rgba(127,127,127,.08))', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
              testResult.ok ? `模型回复：${testResult.reply || '（空回复）'}` : `错误：${testResult.error ?? '未知错误'}`)
            : null),
      );
    }

    function PluginIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': true,
        style: { display: 'block', borderRadius: 4 },
      },
        h('rect', { x: 4, y: 4, width: 56, height: 56, rx: 14, fill: '#0f6cbd' }),
        h('circle', { cx: 22, cy: 32, r: 7, fill: '#ffffff', opacity: 0.95 }),
        h('circle', { cx: 42, cy: 32, r: 7, fill: '#ffffff', opacity: 0.55 }),
        h('path', { d: 'M28 32h7', stroke: '#ffffff', 'stroke-width': 4, 'stroke-linecap': 'round', opacity: 0.9 }),
      );
    }

    /**
     * 侧边栏面板（opt-in）：`main` 键控页面 + `sidebar.panellist` 导航行。
     *
     * 参照 dsh-connect-workbuddy 的同一模式：导航行由槽位的 ENTRY 元数据渲染
     * （label 来自 options.label、图标是行组件），组件返回 null 不会隐藏行，所以
     * 行必须随开关注册/注销；页面则常驻注册，与开关解耦。
     */
    const PANEL_ID = 'dsh-connect-tokenhub';

    /** 模块级开关 store：卡片在写盘成功后更新这里，apply 里的注册控制器订阅它。 */
    const panelWantedStore = (() => {
      const listeners = new Set();
      let wanted = false;
      return {
        get: () => wanted,
        set(next) {
          if (wanted === next) return;
          wanted = next === true;
          for (const listener of [...listeners]) { try { listener(); } catch { /* 单个监听器失败不影响其余 */ } }
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    })();

    /** apply 收到的 ctx，供组件回调（如返回会话）软探测宿主服务。 */
    let clientCtx = null;

    /** 把中间栏交回会话（宿主没有 layout 服务时静默跳过）。 */
    const backToConversation = () => {
      try {
        const layout = clientCtx?.get?.('layout');
        if (layout !== undefined && typeof layout.selectPanel === 'function') layout.selectPanel(null);
      } catch { /* 无 layout 服务的宿主不提供返回按钮行为 */ }
    };

    /** 全屏页面：返回行 + 设置卡片本体（卡片水平居中，返回按钮留在左上）。 */
    function PanelPage(props) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, padding: '16px 4px', alignItems: 'center' } },
        typeof props?.backToConversation === 'function'
          ? h('div', { style: { alignSelf: 'flex-start' } },
            h('button', {
              onClick: () => props.backToConversation(),
              style: {
                padding: '5px 14px', fontSize: 13, borderRadius: 8, cursor: 'pointer',
                border: '1px solid var(--dsh-c-border, rgba(127,127,127,.35))',
                background: 'transparent', color: 'inherit',
              },
            }, '← 返回会话'))
          : null,
        h('div', { style: { width: '100%', maxWidth: 980 } }, h(TokenHubCard, null)),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        clientCtx = ctx;
        try {
          const disposers = [];
          /**
           * 侧栏面板的「活的」注册，独立于其余槽位：只有它们随开关注来关去，
           * 翻开关时不应把设置卡、模型页等一起拆掉重建。
           */
          let panelDisposers = [];
          const syncPanelRegistration = () => {
            for (const dispose of panelDisposers) { try { dispose(); } catch { /* 已释放 */ } }
            panelDisposers = [];
            if (panelWantedStore.get() !== true) return;
            try {
              panelDisposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 8,
                label: () => 'TokenHub',
              }, PluginIcon)));
            } catch (error) {
              console.error('[dsh-connect-tokenhub] sidebar panel row failed to register (host provider unaffected):', error);
            }
          };

          disposers.push(ctx.slots.inject('settings.section', () => {
            const inner = [];
            inner.push(ctx.slots.register({
              name: 'settings.section',
              id: 'tokenhub',
              order: 42,
              label: () => 'TokenHub',
            }, TokenHubCard));
            try {
              const iconInject = ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
                name: 'settings.section.icon',
                id: 'tokenhub',
              }, PluginIcon));
              if (typeof iconInject === 'function') inner.push(iconInject);
            } catch (error) {
              console.error('[dsh-connect-tokenhub] settings nav icon failed to register:', error);
            }
            return () => {
              for (const dispose of inner) { try { dispose(); } catch { /* 已释放 */ } }
            };
          }));

          // 全屏页面（main 键控槽位）常驻注册，与侧栏开关无关。
          try {
            disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
              name: 'main',
              key: PANEL_ID,
              inject: () => ({ backToConversation }),
            }, PanelPage)));
          } catch (error) {
            console.error('[dsh-connect-tokenhub] full page failed to register (host provider unaffected):', error);
          }

          // 开关变化 → 重注册侧栏行；监听器本身也要随插件卸载。
          try {
            disposers.push(ctx.effect(() => panelWantedStore.subscribe(syncPanelRegistration)));
          } catch (error) {
            console.error('[dsh-connect-tokenhub] panel switch subscription failed:', error);
          }
          syncPanelRegistration();

          // 宿主是开关状态的权威：定期从 /status 播种（首次 + 每 30 秒），
          // 覆盖页面刷新、另一处改配置等场景。失败按「关」处理，不报错。
          const seedFromHost = async () => {
            try {
              const response = await fetch(apiUrl('/status'), { headers: { Accept: 'application/json' } });
              if (!response.ok) return;
              const payload = await response.json();
              panelWantedStore.set(payload?.sidebarPanelEnabled === true);
            } catch { /* 宿主不可达时保持现状 */ }
          };
          void seedFromHost();
          const timer = setInterval(() => { void seedFromHost(); }, 30_000);
          try {
            disposers.push(ctx.effect(() => () => clearInterval(timer)));
          } catch {
            // 无 effect 服务的宿主：定时器随页面生命周期存在，不额外处理。
          }

          return () => {
            for (const dispose of panelDisposers) { try { dispose(); } catch { /* 已释放 */ } }
            panelDisposers = [];
            for (const dispose of disposers) { try { dispose(); } catch { /* 已释放 */ } }
          };
        } catch (error) {
          console.error('[dsh-connect-tokenhub] settings section failed to register:', error);
          return undefined;
        }
      },
    };
  },
});
