// 业务操作集中层：文档读写/另存、数据库直连应用与未启用功能开关、运行配置、查找替换与全本比对。
import {
    clone,
    commit,
    createDraft,
    dirty,
    emptyDocument,
    entries,
    findEntry,
    folderMeta,
    writeFolderMeta,
    markSaved,
    overwriteEntry,
    pairEntries,
    removeEntries,
    transfer,
    transformEntries,
    fingerprint,
    normalizeImportedDocument,
    uuid,
} from './core.js';
import {
    DATABASE_KINDS,
    PROMPT_KINDS,
    isDatabaseKind,
    isPromptKind,
    audit as auditDb,
    assertSafePatch,
} from './database-model.js';
import * as prompts from './prompt-model.js';
import { planDatabaseReplacement, applyDatabaseReplacement } from './database-replace.js';
import { $, $$, esc, field, modal, notify, download, pickFile, parseDocumentText, yamlString, values, run } from './ui.js';
import { renderInlineDiffHtml } from './diff-search.js';
import { rpc } from './bridge.js';
import { yamlEntry } from './world-yaml.js';

export const KIND_LABEL = {
    preset: '预设',
    worldbook: '世界书',
    character: '角色卡',
    ...DATABASE_KINDS,
};

async function fileToBase64(file) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return btoa(binary);
}

function downloadBase64(fileName, base64, mimeType = 'image/png') {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const FEATURE_LABELS = [
    ['autoUpdateEnabled', '表格自动更新 (填表)'],
    ['plotEnabled', '剧情推进总开关'],
    ['contentReplaceEnabled', '正文替换总开关'],
    ['vectorMemoryEnabled', '向量记忆与总结'],
    ['continuationPageEnabled', '智能续写功能页'],
    ['worldSimulationPageEnabled', '格林推演功能页'],
    ['externalImportPageEnabled', '外部导入功能页'],
    ['desktopPetEnabled', '数据库桌宠'],
    ['silentModeEnabled', '静默模式'],
];

export const dbCall = (method, args = {}) => rpc('database.call', { method, args });
export const charCall = (method, args = {}) => rpc('character.call', { method, args });

function shortRefLabel(text, max = 6) {
    const s = String(text || '').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function describeWorldbookBinding(lists, name) {
    const globalSet = new Set(lists?.global || []);
    const mainWorld = lists?.mainWorld || '';
    const auxSet = new Set(lists?.auxiliary || []);
    const chatWorld = lists?.chatWorld || '';
    const personaWorld = lists?.personaWorld || '';

    const isGlobal = globalSet.has(name);
    const isMain = Boolean(mainWorld && mainWorld === name);
    const isAux = auxSet.has(name);
    const isChat = Boolean(chatWorld && chatWorld === name);
    const isActivePersona = Boolean(personaWorld && personaWorld === name);

    const activeTags = [];
    if (isGlobal) activeTags.push('全局');
    if (isMain) activeTags.push('角色主');
    if (isAux) activeTags.push('角色附');
    if (isActivePersona) activeTags.push('人设');
    if (isChat) activeTags.push('聊天');

    const ref = lists?.worldBindings?.[name] || null;
    const characters = Array.isArray(ref?.characters) ? ref.characters : [];
    const personas = Array.isArray(ref?.personas) ? ref.personas : [];
    const isActive = activeTags.length > 0;
    const isBound = isActive || characters.length > 0 || personas.length > 0;
    const group = isGlobal ? 'global' : isActive ? 'local' : isBound ? 'bound' : 'unbound';

    let badgeKind = 'unbound';
    let badgeText = '未绑定';
    if (isActive) {
        badgeKind = 'live';
        badgeText = activeTags.join('·');
    } else if (isBound) {
        badgeKind = 'bound';
        const total = characters.length + personas.length;
        const firstName = characters[0]?.name || personas[0]?.name || '';
        if (firstName) {
            badgeText = total > 1 ? `${shortRefLabel(firstName)} +${total - 1}` : shortRefLabel(firstName);
        } else {
            badgeText = '已绑定';
        }
    }

    const tipParts = [];
    if (isGlobal) tipParts.push('全局世界书');
    if (isChat) tipParts.push('当前聊天世界书');
    if (characters.length) {
        const charNames = characters
            .slice(0, 8)
            .map((c) => `${c.name}(${c.primary && c.auxiliary ? '主+附' : c.primary ? '主' : '附'})`)
            .join('、');
        tipParts.push(
            `绑定角色(${characters.length})：${charNames}${characters.length > 8 ? ' 等…' : ''}`,
        );
    }
    if (personas.length) {
        const pNames = personas
            .slice(0, 6)
            .map((p) => p.name)
            .join('、');
        tipParts.push(`绑定人设(${personas.length})：${pNames}${personas.length > 6 ? ' 等…' : ''}`);
    }
    const tooltip = tipParts.length ? tipParts.join(' ｜ ') : '未绑定任何全局、角色卡、人设或当前聊天';

    return {
        isActive,
        isBound,
        group,
        tags: activeTags,
        badgeKind,
        badgeText,
        tooltip,
        characters,
        personas,
    };
}

export function createActions(ctxApi) {
    async function openNewTabDialog(defaultKind = 'preset') {
        const lists = ctxApi.runtime().lists || { presets: [], worldbooks: [] };
        let caps = ctxApi.dbCaps();
        if (!caps) {
            try {
                caps = await dbCall('capabilities');
                ctxApi.setDbCaps(caps);
            } catch {}
        }
        const kindChoices = [
            ['preset', '预设'],
            ['worldbook', '世界书'],
            ['character', '角色卡'],
            {
                group: '数据库',
                items: [
                    ['plot', '剧情推进'],
                    ['tableTemplate', '表格模板'],
                    ['contentReplace', '正文替换'],
                    ...Object.entries(PROMPT_KINDS).map(([k, l]) => [k, l]),
                ],
            },
        ];

        const chosen = await modal(
            '打开或新建标签页',
            field('kind', '文档类型', defaultKind || 'preset', 'select', { choices: kindChoices }) +
                '<div data-open-dynamic><p class="muted">正在读取列表…</p></div>',
            {
                wide: false,
                hideCancel: true,
                submit: '打开',
                footer: '<button type="button" data-open-new>新建空白/默认</button>',
                onMount(dialog, close) {
                    const kindSel = $('[name="kind"]', dialog);
                    const box = $('[data-open-dynamic]', dialog);

                    const renderGroupedPicker = (groups, defaultVal) => {
                        const flat = groups.flatMap((g) => g.items);
                        if (!flat.length) {
                            box.innerHTML = '<p class="muted">该分类暂无已保存项目，可点击下方「新建空白/默认」。</p>';
                            return;
                        }
                        let selectedVal =
                            defaultVal && flat.some((x) => x.value === defaultVal) ? defaultVal : flat[0].value;
                        box.innerHTML =
                            '<div class="open-picker">' +
                            '<input type="search" data-open-filter placeholder="搜索名称…" style="width:100%">' +
                            `<input type="hidden" name="name" value="${esc(selectedVal)}">` +
                            '<div class="open-picker-list" data-picker-list></div>' +
                            '</div>';
                        const filter = $('[data-open-filter]', box);
                        const hidden = $('[name="name"]', box);
                        const listEl = $('[data-picker-list]', box);

                        const draw = () => {
                            const q = filter.value.trim().toLowerCase();
                            const html = groups
                                .map((g) => {
                                    const items = g.items.filter(
                                        (it) => !q || it.label.toLowerCase().includes(q) || (it.tag || '').toLowerCase().includes(q),
                                    );
                                    if (!items.length) return '';
                                    return (
                                        (g.title ? `<div class="picker-group-title"><span>${esc(g.title)}</span></div>` : '') +
                                        items
                                            .map(
                                                (it) =>
                                                    `<button type="button" class="picker-item ${it.value === selectedVal ? 'active' : ''}" data-pick-val="${esc(it.value)}" title="${esc(it.tooltip || it.label)}">` +
                                                    (it.isLive
                                                        ? '<span class="lamp-dot is-live" title="当前生效"></span>'
                                                        : it.isBound
                                                          ? '<span class="lamp-dot is-bound" title="已绑定"></span>'
                                                          : '') +
                                                    `<span class="picker-item-label">${esc(it.label)}</span>` +
                                                    (it.tag
                                                        ? `<span class="badge ${it.tagKind === 'unbound' ? 'badge-unbound' : it.tagKind === 'bound' ? 'badge-bound' : ''}">${esc(it.tag)}</span>`
                                                        : '') +
                                                    '</button>',
                                            )
                                            .join('')
                                    );
                                })
                                .filter(Boolean)
                                .join('');
                            listEl.innerHTML = html || '<p class="muted" style="padding:10px;text-align:center">无匹配项</p>';
                            for (const btn of $$('[data-pick-val]', listEl)) {
                                btn.onclick = () => {
                                    selectedVal = btn.dataset.pickVal;
                                    hidden.value = selectedVal;
                                    for (const b of $$('[data-pick-val]', listEl))
                                        b.classList.toggle('active', b === btn);
                                };
                                btn.ondblclick = () => {
                                    selectedVal = btn.dataset.pickVal;
                                    hidden.value = selectedVal;
                                    close({ kind: kindSel.value, name: selectedVal });
                                };
                            }
                        };
                        filter.oninput = draw;
                        draw();
                    };

                    const loadKind = async () => {
                        const k = kindSel.value;
                        box.innerHTML = '<p class="muted">正在读取列表…</p>';
                        try {
                            if (k === 'preset') {
                                const names = lists.presets || [];
                                const cur = lists.currentPreset || '';
                                const items = names.map((n) => ({
                                    value: n,
                                    label: n,
                                    isLive: Boolean(cur && n === cur),
                                    tag: cur && n === cur ? '当前' : '',
                                }));
                                items.sort((a, b) => Number(b.isLive) - Number(a.isLive));
                                renderGroupedPicker([{ title: '酒馆预设', items }], cur || names[0] || '');
                            } else if (k === 'worldbook') {
                                const all = lists.worldbooks || [];
                                const groupMap = { global: [], local: [], bound: [], unbound: [] };
                                for (const n of all) {
                                    const info = describeWorldbookBinding(lists, n);
                                    groupMap[info.group].push({
                                        value: n,
                                        label: n,
                                        isLive: info.isActive,
                                        isBound: info.isBound && !info.isActive,
                                        tag: info.badgeText,
                                        tagKind: info.badgeKind,
                                        tooltip: `${n}（${info.tooltip}）`,
                                    });
                                }
                                const groups = [];
                                if (groupMap.global.length)
                                    groups.push({ title: '全局世界书', items: groupMap.global });
                                if (groupMap.local.length)
                                    groups.push({ title: '当前生效（角色 / 人设 / 聊天）', items: groupMap.local });
                                if (groupMap.bound.length)
                                    groups.push({ title: '已绑定（其他角色 / 人设）', items: groupMap.bound });
                                if (groupMap.unbound.length)
                                    groups.push({ title: '未绑定世界书', items: groupMap.unbound });
                                const firstDefault =
                                    groupMap.global[0]?.value ||
                                    groupMap.local[0]?.value ||
                                    groupMap.bound[0]?.value ||
                                    groupMap.unbound[0]?.value ||
                                    '';
                                renderGroupedPicker(groups, firstDefault);
                            } else if (k === 'character') {
                                const res = await charCall('list', { refresh: false });
                                ctxApi.setCharacterCatalog?.(res);
                                const items = (res?.items || []).map((c) => ({
                                    value: c.avatar,
                                    label: c.name,
                                    isLive: Boolean(c.isCurrent),
                                    tag: c.isCurrent ? '当前对话' : c.world ? '已绑世界书' : '',
                                }));
                                items.sort((a, b) => Number(b.isLive) - Number(a.isLive));
                                renderGroupedPicker([{ title: '酒馆角色卡', items }], res?.currentAvatar || items[0]?.value || '');
                            } else {
                                const res = await dbCall('list', { kind: k });
                                const items = (res?.items || []).map((i) => ({
                                    value: i.name,
                                    label: i.name,
                                    isLive: Boolean(i.isActive),
                                    tag: i.isActive ? '当前' : '',
                                }));
                                if (!res?.matchedActive) {
                                    items.unshift({
                                        value: '__LIVE__',
                                        label: '当前实际生效',
                                        isLive: true,
                                        tag: '未存库',
                                    });
                                }
                                const defaultVal = res?.matchedActive && res.activeName ? res.activeName : items[0]?.value || '';
                                renderGroupedPicker([{ title: KIND_LABEL[k], items }], defaultVal);
                            }
                        } catch (err) {
                            box.innerHTML = `<p class="form-error">${esc(err.message)}</p>`;
                        }
                    };
                    kindSel.onchange = loadKind;
                    $('[data-open-new]', dialog).onclick = () => close({ action: 'new', kind: kindSel.value });
                    void loadKind();
                },
            },
        );
        if (!chosen) return;
        const kind = chosen.kind;
        if (chosen.action === 'new') return createNewDocumentTab(kind);
        if (chosen.name === '__LIVE__') return loadCurrentPromptTab(kind);
        if (!chosen.name) throw Error('请先选择一个文档，或点击「新建空白/默认」');
        return openExistingTab(kind, chosen.name);
    }

    const openingTabs = new Map();

    async function openExistingTab(kind, name) {
        // 如果已打开同一文档，直接激活该标签页
        const existing = ctxApi.findTab(kind, name);
        if (existing) {
            await ctxApi.activateTab(existing.id);
            notify('已切换到已打开标签：「' + (existing.name || name) + '」');
            return;
        }
        const lockKey = `${kind}\0${name}`;
        if (openingTabs.has(lockKey)) return openingTabs.get(lockKey);
        const task = (async () => {
            if (kind === 'preset' || kind === 'worldbook') {
                const raw = await rpc('documents.read', { kind, name });
                const d = createDraft(kind, raw, name, true, { takeOwnership: true });
                await ctxApi.addTab(d);
                notify('已打开「' + name + '」');
                return;
            }
            if (kind === 'character') {
                const res = await charCall('read', { avatar: name });
                const d = createDraft('character', res.raw, res.name, true, { takeOwnership: true });
                d.avatar = res.avatar;
                d.sourceName = res.avatar;
                d.charTags = res.tags || [];
                d.charAuxWorlds = res.auxiliary || [];
                d.avatarVersion = Date.now();
                await ctxApi.addTab(d);
                notify('已打开角色卡「' + res.name + '」');
                return;
            }
            const res = await dbCall('read', { kind, name });
            const d = createDraft(kind, res.raw, res.name, true, { takeOwnership: true });
            d.nativeRevision = res.revision;
            d.nativeScope = res.scope;
            await ctxApi.addTab(d);
            notify('已打开数据库文档「' + res.name + '」');
        })();
        openingTabs.set(lockKey, task);
        try {
            return await task;
        } finally {
            openingTabs.delete(lockKey);
        }
    }

    async function createNewDocumentTab(kind) {
        if (kind === 'preset') {
            const raw = await rpc('documents.currentPreset');
            const d = createDraft('preset', raw, '新预设草稿', false);
            await ctxApi.addTab(d);
            notify('已按当前酒馆设置创建预设草稿');
            return;
        }
        if (kind === 'worldbook') {
            const d = createDraft('worldbook', emptyDocument('worldbook'), '新世界书草稿', false);
            await ctxApi.addTab(d);
            return;
        }
        if (kind === 'character') {
            const d = createDraft('character', emptyDocument('character'), '新角色卡草稿', false);
            d.avatar = '';
            d.charTags = [];
            d.charAuxWorlds = [];
            await ctxApi.addTab(d);
            notify('已创建空白角色卡草稿');
            return;
        }
        const def = await dbCall('defaults', { kind });
        const d = createDraft(kind, def, '新建 · ' + KIND_LABEL[kind], false);
        await ctxApi.addTab(d);
        notify('已创建默认草稿：「' + KIND_LABEL[kind] + '」');
    }

    async function loadCurrentPromptTab(kind) {
        const existing = ctxApi.findLiveTab?.(kind);
        if (existing) {
            await ctxApi.activateTab(existing.id);
            notify('已切换到已打开标签：「' + existing.name + '」');
            return;
        }
        const lockKey = 'live:' + kind;
        if (openingTabs.has(lockKey)) return openingTabs.get(lockKey);
        const task = (async () => {
            const res = await dbCall('current', { kind });
            const matched = res.matchedActive && res.activeName ? res.activeName : null;
            const label = matched || KIND_LABEL[kind];
            const d = createDraft(kind, res.raw, label, Boolean(matched), { fromLive: true });
            d.nativeScope = res.scope;
            await ctxApi.addTab(d, { liveKey: lockKey });
            notify('已读取：' + (matched || res.scopeLabel || KIND_LABEL[kind]));
        })();
        openingTabs.set(lockKey, task);
        try {
            return await task;
        } finally {
            openingTabs.delete(lockKey);
        }
    }

    async function parseImportedFile(kind, file) {
        const text = await file.text();
        let raw = await parseDocumentText(text);
        if (isPromptKind(kind)) raw = await dbCall('importPrompt', { kind, raw });
        const res = normalizeImportedDocument(kind, raw, file.name);
        if (isDatabaseKind(kind)) {
            const issues = auditDb({ kind, raw: res.raw });
            if (issues.length) throw Error(issues.join('；'));
        }
        return res;
    }

    async function persistDocumentToLibrary(kind, raw, targetName, { create = false, base = null } = {}) {
        if (!isDatabaseKind(kind)) {
            return rpc('documents.save', {
                kind,
                name: targetName,
                raw: clone(raw),
                base: create ? null : clone(base),
                create,
            });
        }
        const issues = auditDb({ kind, raw });
        if (issues.length) throw Error(issues.join('；'));
        return dbCall('save', {
            kind,
            name: targetName,
            raw: clone(raw),
            create,
        });
    }

    async function uniqueImportName(kind, baseName) {
        const clean = String(baseName || '导入文档').trim() || '导入文档';
        const used = new Set((ctxApi.listTabNames ? ctxApi.listTabNames(kind) : []) || []);
        const lists = ctxApi.runtime().lists || {};
        if (kind === 'preset') {
            for (const n of lists.presets || []) used.add(n);
        } else if (kind === 'worldbook') {
            for (const n of lists.worldbooks || []) used.add(n);
        } else {
            try {
                const res = await dbCall('list', { kind });
                for (const i of res?.items || []) used.add(i.name);
            } catch {}
        }
        if (!used.has(clean)) return clean;
        let idx = 2;
        let candidate = `${clean} (导入)`;
        while (used.has(candidate)) {
            candidate = `${clean} (导入 ${idx++})`;
        }
        return candidate;
    }

    async function importCharacterFile(d = null, updateInPlace = false) {
        if (updateInPlace) {
            if (!d || d.kind !== 'character' || !d.avatar) throw Error('请先打开一张已保存的角色卡再更新');
            const ok = await modal(
                '更新角色卡 · ' + d.name,
                `<p>选择新版角色卡文件（PNG / JSON / YAML / CharX）覆盖当前角色卡 <strong>${esc(d.name)}</strong>。</p>` +
                    `<p class="muted">将先自动备份旧版，并原位保留原文件名、聊天记录、酒馆标签与附加世界书绑定。</p>`,
                { submit: '选择文件并更新' },
            );
            if (!ok) return;
        }
        const file = await pickFile('.png,.json,.yaml,.yml,.charx,.byaf');
        if (!file) return;
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (!['png', 'json', 'yaml', 'yml', 'charx', 'byaf'].includes(ext)) {
            throw Error('不支持的角色卡格式：' + ext);
        }
        const dataBase64 = await fileToBase64(file);
        const res = await charCall('import', {
            fileName: file.name,
            fileType: ext,
            dataBase64,
            preservedName: updateInPlace ? d.avatar : '',
        });
        ctxApi.setCharacterCatalog?.(res.list);
        if (updateInPlace && d) {
            markSaved(d, res.name, res.raw);
            d.avatar = res.avatar;
            d.sourceName = res.avatar;
            d.charTags = res.tags || [];
            d.charAuxWorlds = res.auxiliary || [];
            d.avatarVersion = res.avatarVersion || Date.now();
            ctxApi.afterSave(d, { name: res.name, sourceName: res.avatar, asNew: false });
            notify('角色卡已更新：「' + res.name + '」（已保留原聊天与标签）');
            return;
        }
        const nextDraft = createDraft('character', res.raw, res.name, true, { takeOwnership: true });
        nextDraft.avatar = res.avatar;
        nextDraft.sourceName = res.avatar;
        nextDraft.charTags = res.tags || [];
        nextDraft.charAuxWorlds = res.auxiliary || [];
        nextDraft.avatarVersion = res.avatarVersion || Date.now();
        await ctxApi.addTab(nextDraft);
        notify('已导入角色卡：「' + res.name + '」');
    }

    async function importDocumentTab(kind) {
        if (kind === 'character') return importCharacterFile(null, false);
        const file = await pickFile(kind === 'worldbook' ? '.json,.yaml,.yml' : '.json');
        if (!file) return;
        const { raw, name } = await parseImportedFile(kind, file);
        const suggestedName = await uniqueImportName(kind, name);
        const kindLabel = KIND_LABEL[kind] || '预设库';
        const v = await modal(
            `导入并保存${kindLabel}`,
            field('name', '保存名称', suggestedName, 'text', { required: true }) +
                `<p class="muted">确认后将直接保存到左侧「${esc(kindLabel)}」列表并打开新标签页，<strong>不会切换酒馆或数据库当前生效的预设</strong>。</p>`,
            { submit: '导入并保存' },
        );
        if (!v) return;
        const targetName = v.name.trim();
        if (!targetName) throw Error('名称不能为空');
        // create: true 确保不覆盖已有预设，也不改变当前激活预设
        const res = await persistDocumentToLibrary(kind, raw, targetName, { create: true });
        const d = createDraft(kind, res.raw, res.name, true, { takeOwnership: true });
        if (isDatabaseKind(kind)) {
            d.nativeRevision = res.revision;
            d.nativeScope = res.scope;
            ctxApi.addReceipt(res, '导入 · ' + res.name);
            if (res.needsReload) ctxApi.markNeedsReload();
        }
        await ctxApi.addTab(d);
        ctxApi.afterSave(d, {
            name: res.name,
            sourceName: res.name,
            asNew: false,
            refreshWorlds: kind === 'worldbook',
        });
        notify(`已导入并保存到「${kindLabel}」：「${res.name}」`);
    }

    async function importIntoDraft(d) {
        if (d?.kind === 'character') return importCharacterFile(null, false);
        return importDocumentTab(d?.kind || 'preset');
    }

    async function renameDocument(d, tab) {
        if (!d || !tab) throw Error('没有可重命名的文档');
        const oldDisplay = d.kind === 'character' ? d.name : d.sourceName || d.name;
        const v = await modal(
            '重命名 · ' + oldDisplay,
            field('name', '新名称', oldDisplay, 'text', { required: true }) +
                (d.sourceName
                    ? '<p class="muted">将先自动备份原件再执行重命名' +
                      (d.kind === 'character' ? '（同步迁移聊天目录、标签与附加世界书）。' : '。') +
                      '</p>'
                    : '<p class="muted">当前文档尚未入库，将直接修改草稿标签名称。</p>'),
            { submit: '确认重命名' },
        );
        if (!v) return;
        const newName = v.name.trim();
        if (!newName || newName === oldDisplay) return;

        if (!d.sourceName) {
            d.name = newName;
            if (d.kind === 'character') {
                d.raw.name = newName;
                d.raw.data.name = newName;
            }
            tab.name = newName;
            ctxApi.markMutated(d);
            notify('草稿已重命名为「' + newName + '」');
            return;
        }
        if (d.kind === 'character') {
            const res = await charCall('rename', { avatar: d.avatar || d.sourceName, newName });
            ctxApi.setCharacterCatalog?.(res.list);
            try {
                ctxApi.runtime().lists = await rpc('documents.list');
            } catch {}
            d.name = res.name;
            d.avatar = res.avatar;
            d.sourceName = res.avatar;
            d.raw.name = res.name;
            d.raw.data.name = res.name;
            if (d.base) {
                d.base.name = res.name;
                d.base.data.name = res.name;
            }
            d.avatarVersion = Date.now();
            tab.name = res.name;
            tab.sourceName = res.avatar;
            ctxApi.markMutated(d);
            notify('角色卡已重命名为「' + res.name + '」');
            return;
        }
        if (d.kind === 'preset') {
            const lists = await rpc('preset.rename', { oldName: d.sourceName, name: newName });
            ctxApi.runtime().lists = lists;
            d.name = newName;
            d.sourceName = newName;
            tab.name = newName;
            tab.sourceName = newName;
            ctxApi.markMutated(d);
            notify('预设已重命名为「' + newName + '」');
            return;
        }
        if (d.kind === 'worldbook') {
            const lists = await rpc('world.rename', { oldName: d.sourceName, name: newName });
            ctxApi.runtime().lists = lists;
            d.name = newName;
            d.sourceName = newName;
            tab.name = newName;
            tab.sourceName = newName;
            ctxApi.markMutated(d);
            notify('世界书已重命名为「' + newName + '」');
            return;
        }
        const res = await dbCall('rename', { kind: d.kind, oldName: d.sourceName, name: newName });
        d.name = newName;
        d.sourceName = newName;
        tab.name = newName;
        tab.sourceName = newName;
        if (res.needsReload) ctxApi.markNeedsReload();
        ctxApi.addReceipt(res, '重命名 · ' + oldDisplay + ' → ' + newName);
        ctxApi.afterSave(d, { name: newName, asNew: false });
        notify('数据库预设已重命名为「' + newName + '」');
    }

    async function deleteDocument(d, tab) {
        if (!d || !tab) return;
        if (!d.sourceName) {
            await ctxApi.closeTab(tab.id, true);
            notify('已从顶栏移除「' + tab.name + '」');
            return;
        }
        if (d.kind === 'character') {
            const v = await modal(
                '删除角色卡 · ' + d.name,
                `<p>确定永久删除角色卡 <strong>${esc(d.name)}</strong> 吗？删除前将自动备份原件。</p>` +
                    field('deleteChats', '同时删除该角色关联的全部聊天记录（谨慎勾选）', false, 'checkbox'),
                { submit: '确认删除' },
            );
            if (!v) return;
            const res = await charCall('delete', {
                avatars: [d.avatar || d.sourceName],
                deleteChats: Boolean(v.deleteChats),
            });
            ctxApi.setCharacterCatalog?.(res.list);
            try {
                ctxApi.runtime().lists = await rpc('documents.list');
            } catch {}
            await ctxApi.closeTab(tab.id, true);
            notify('已删除角色卡「' + d.name + '」（已自动备份）');
            return;
        }
        const ok = await modal(
            '删除文档 · ' + d.sourceName,
            `<p>确定永久删除 <strong>${esc(d.sourceName)}</strong> 吗？删除前将自动创建备份文件。</p>`,
            { submit: '确认删除' },
        );
        if (!ok) return;
        if (d.kind === 'preset') {
            ctxApi.runtime().lists = await rpc('preset.delete', { name: d.sourceName });
        } else if (d.kind === 'worldbook') {
            ctxApi.runtime().lists = await rpc('world.delete', { name: d.sourceName });
        } else {
            const res = await dbCall('delete', { kind: d.kind, name: d.sourceName });
            if (res.needsReload) ctxApi.markNeedsReload();
            ctxApi.addReceipt(res, '删除 · ' + d.sourceName);
        }
        await ctxApi.closeTab(tab.id, true);
        notify('已删除「' + d.sourceName + '」（已自动备份）');
    }

    async function saveDraft(d, asNew = false, { suppressAutoClose = false, trigger = 'save' } = {}) {
        if (!d) throw Error('没有活动文档');
        if (d.kind === 'character') {
            const create = asNew || !d.avatar;
            if (create) {
                const v = await modal(
                    asNew ? '另存为新角色卡副本' : '保存为新角色卡',
                    field('name', '新角色卡名称', d.name + (asNew ? ' - 副本' : ''), 'text', { required: true }),
                    { submit: '保存' },
                );
                if (!v) return false;
                const res = await charCall('saveAs', {
                    sourceAvatar: d.avatar || '',
                    name: v.name.trim(),
                    raw: clone(d.raw),
                });
                ctxApi.setCharacterCatalog?.(res.list);
                if (!asNew) {
                    markSaved(d, res.name, res.raw);
                    d.avatar = res.avatar;
                    d.sourceName = res.avatar;
                    d.charTags = res.tags || [];
                    d.charAuxWorlds = res.auxiliary || [];
                    d.avatarVersion = Date.now();
                    ctxApi.afterSave(d, { name: res.name, sourceName: res.avatar, asNew: false });
                } else {
                    const copyDraft = createDraft('character', res.raw, res.name, true, { takeOwnership: true });
                    copyDraft.avatar = res.avatar;
                    copyDraft.sourceName = res.avatar;
                    copyDraft.charTags = res.tags || [];
                    copyDraft.charAuxWorlds = res.auxiliary || [];
                    copyDraft.avatarVersion = Date.now();
                    await ctxApi.addTab(copyDraft);
                }
                notify((asNew ? '已另存角色卡副本：「' : '已保存并应用新角色卡：「') + res.name + '」');
                if (!asNew && !suppressAutoClose && ctxApi.shouldCloseOnSave?.()) {
                    await ctxApi.requestClose?.();
                }
                return true;
            }
            const res = await charCall('save', {
                avatar: d.avatar,
                raw: clone(d.raw),
                base: clone(d.base),
            });
            markSaved(d, res.name, res.raw);
            d.avatar = res.avatar;
            d.sourceName = res.avatar;
            d.charTags = res.tags || [];
            d.charAuxWorlds = res.auxiliary || [];
            const freshList = await charCall('list', { refresh: false });
            ctxApi.setCharacterCatalog?.(freshList);
            ctxApi.afterSave(d, { name: res.name, sourceName: res.avatar, asNew: false });
            notify('已保存并应用角色卡：「' + res.name + '」');
            if (!suppressAutoClose && ctxApi.shouldCloseOnSave?.()) {
                await ctxApi.requestClose?.();
            }
            return true;
        }
        let targetName = d.sourceName;
        const create = asNew || !d.sourceName;
        if (create) {
            const v = await modal(
                asNew ? '另存为新文档' : '首次保存文档',
                field('name', '新名称', d.name + (asNew ? ' - 副本' : ''), 'text', { required: true }),
                { submit: asNew ? '另存为副本' : '保存并应用' },
            );
            if (!v) return false;
            targetName = v.name.trim();
        }
        if (!isDatabaseKind(d.kind)) {
            const res = await persistDocumentToLibrary(d.kind, d.raw, targetName, { create, base: d.base });
            if (!asNew) markSaved(d, res.name, res.raw);
            ctxApi.afterSave(d, { name: res.name, asNew, refreshWorlds: d.kind === 'worldbook' && create });
            notify((asNew ? '已另存副本：「' : '已保存并应用：「') + res.name + '」');
            if (!asNew && !suppressAutoClose && ctxApi.shouldCloseOnSave?.()) {
                await ctxApi.requestClose?.();
            }
            return true;
        }
        const res = await persistDocumentToLibrary(d.kind, d.raw, targetName, { create });
        if (!asNew) {
            markSaved(d, res.name, res.raw);
            d.nativeRevision = res.revision;
            d.nativeScope = res.scope;
        }
        ctxApi.addReceipt(res, (asNew ? '另存为 · ' : '保存 · ') + res.name);
        if (res.needsReload) ctxApi.markNeedsReload();
        ctxApi.afterSave(d, { name: res.name, asNew });
        if (asNew) {
            notify(
                '已另存副本：「' +
                    res.name +
                    '」' +
                    (res.needsReload ? '（顶部可一键刷新酒馆同步内存）' : ''),
            );
            return true;
        }
        notify('已保存到预设库，请确认应用范围或差异预览…');
        return await applyDatabaseDraft(d, { skipSaveCheck: true, suppressAutoClose, trigger });
    }

    async function applyDatabaseDraft(
        d,
        { skipSaveCheck = false, suppressAutoClose = false, trigger = 'activate' } = {},
    ) {
        if (!d || !isDatabaseKind(d.kind)) return false;
        if (!skipSaveCheck && (!d.sourceName || dirty(d))) {
            const autoSave = await modal(
                '应用前需先保存',
                '<p>当前草稿有未保存修改，是否先保存到预设库再继续应用？</p>',
                { submit: '先保存并继续' },
            );
            if (!autoSave) return false;
            return await saveDraft(d, false, { suppressAutoClose, trigger });
        }
        const caps = ctxApi.dbCaps() || (await dbCall('capabilities'));
        const scopes = caps.scopes?.[d.kind] || ['global'];
        let chosenScope = scopes[0];
        if (scopes.length > 1) {
            const c = await modal(
                '选择应用范围',
                field('scope', '目标作用域', scopes[0], 'select', {
                    choices: scopes.map((s) => [
                        s,
                        {
                            chat: '当前聊天',
                            global: '全局数据库配置',
                            defaults: '世界书 Agent 全局默认',
                            worldbook: '当前绑定世界书',
                        }[s] || s,
                    ]),
                }),
                { submit: '预览差异' },
            );
            if (!c) return false;
            chosenScope = c.scope;
        }
        const preview = await dbCall('previewApply', {
            kind: d.kind,
            name: d.sourceName,
            applyScope: chosenScope,
            target: chosenScope,
        });
        const canEnableToggle = ['plot', 'promptContinuation', 'promptSimulation', 'contentReplace'].includes(d.kind);
        let diffSection = '';
        if (isPromptKind(d.kind) && preview.before && preview.after) {
            const changedGroups = Object.keys(preview.after.groups).filter(
                (k) => JSON.stringify(preview.before.groups[k]) !== JSON.stringify(preview.after.groups[k]),
            );
            diffSection = changedGroups.length
                ? changedGroups
                      .map((k) => {
                          const r = renderInlineDiffHtml(
                              JSON.stringify(preview.before.groups[k], null, 2),
                              JSON.stringify(preview.after.groups[k], null, 2),
                          );
                          return `<details open><summary>${esc(prompts.groupLabel(k))}（${r.changedCount} 处行变化）</summary><div class="pww-diff-box">${r.html}</div></details>`;
                      })
                      .join('')
                : '<p class="muted">内容与当前生效配置完全一致。</p>';
        }
        const confirmed = await modal(
            '确认应用 · ' + d.name,
            `<p>${esc(preview.warning || '')}</p>` +
                (preview.scopeLabel ? `<p><strong>目标：</strong>${esc(preview.scopeLabel)}</p>` : '') +
                diffSection +
                (canEnableToggle
                    ? field('enableFeature', '同时开启该数据库功能的总开关/功能页', false, 'checkbox')
                    : ''),
            { wide: true, submit: '备份并应用' },
        );
        if (!confirmed) return false;
        const result = await dbCall('apply', {
            token: preview.token,
            confirmedDestructive: true,
            enableFeature: Boolean(confirmed.enableFeature),
        });
        d.appliedRevision = d.nativeRevision;
        ctxApi.addReceipt(result, '应用 · ' + d.name);
        if (result.needsReload) ctxApi.markNeedsReload();
        if (ctxApi.afterApply) await ctxApi.afterApply(d, result);
        else ctxApi.refreshView();
        notify('应用成功：「' + d.name + '」' + (result.needsReload ? '（点击顶部横幅一键刷新酒馆生效）' : ''));
        if (!suppressAutoClose) {
            const shouldClose =
                trigger === 'save' ? ctxApi.shouldCloseOnSave?.() : ctxApi.shouldCloseOnActivate?.();
            if (shouldClose) await ctxApi.requestClose?.();
        }
        return true;
    }

    async function activateInHost(d) {
        if (!d) return;
        if (isDatabaseKind(d.kind)) {
            return applyDatabaseDraft(d, { trigger: 'activate' });
        }
        const isChar = d.kind === 'character';
        const needsSave = isChar ? !d.avatar || dirty(d) : !d.sourceName || dirty(d);
        if (needsSave) {
            const actionLabel = d.kind === 'worldbook' ? '绑定全局世界书' : '切换酒馆当前项目';
            const ok = await modal(
                `${actionLabel}前需先保存`,
                '<p>当前草稿有未保存修改或尚未存入酒馆列表，是否先保存再继续？</p>',
                { submit: '先保存并继续' },
            );
            if (!ok) return;
            await saveDraft(d, false, { suppressAutoClose: true });
            if ((isChar ? !d.avatar : !d.sourceName) || dirty(d)) return;
        }
        if (d.kind === 'preset') {
            ctxApi.runtime().lists = await rpc('preset.select', { name: d.sourceName });
            ctxApi.refreshView();
            notify('已切换酒馆当前预设：「' + d.sourceName + '」');
            if (ctxApi.shouldCloseOnActivate?.()) await ctxApi.requestClose?.();
            return;
        }
        if (d.kind === 'worldbook') {
            const lists = ctxApi.runtime().lists || {};
            const isGlobal = (lists.global || []).includes(d.sourceName);
            ctxApi.runtime().lists = await rpc('world.bind', {
                name: d.sourceName,
                target: 'global',
                remove: isGlobal,
            });
            ctxApi.refreshView();
            notify((isGlobal ? '已取消全局世界书绑定：「' : '已绑定为全局世界书：「') + d.sourceName + '」');
            if (ctxApi.shouldCloseOnActivate?.()) await ctxApi.requestClose?.();
            return;
        }
        if (d.kind === 'character') {
            const cat = await charCall('select', { avatar: d.avatar });
            if (cat) ctxApi.setCharacterCatalog?.(cat);
            try {
                ctxApi.runtime().lists = await rpc('documents.list');
            } catch {}
            ctxApi.refreshView();
            notify('已切换酒馆当前角色：「' + d.name + '」');
            if (ctxApi.shouldCloseOnActivate?.()) await ctxApi.requestClose?.();
        }
    }

    async function openFeatureSwitchDialog() {
        const caps = await dbCall('capabilities');
        ctxApi.setDbCaps(caps);
        const f = caps.features || {};
        const rt = caps.runtime || {};
        const us = rt.userscript || null;
        const usSectionHtml = us
            ? `<div class="settings-card" style="margin-bottom:10px">
                  <div class="settings-card-head">
                      <strong>酒馆助手脚本 · ${esc(us.name || '数据库')}</strong>
                      <label class="mini-switch" title="启用/停用该酒馆助手脚本">
                          <input type="checkbox" data-us-enabled ${us.enabled ? 'checked' : ''}><span></span>
                      </label>
                  </div>
                  ${
                      us.isLegacyRuntime
                          ? '<p class="muted" style="color:var(--warn);margin:4px 0 8px">检测到旧版工作台遗留的本地 runtime 路径；填写原版版本号（如 test30.5）并点击「保存脚本版本」即可切换回官方 CDN。</p>'
                          : !us.globalEnabled
                            ? '<p class="muted" style="margin:4px 0 8px">提示：酒馆助手「全局脚本总开关」当前处于关闭状态。</p>'
                            : ''
                  }
                  <div class="row" style="gap:6px;align-items:flex-end;flex-wrap:wrap">
                      <label class="field" style="flex:0 0 150px;margin:0">
                          <span>版本号 (@tag)</span>
                          <input type="text" data-us-ver value="${esc(us.versionTag || '')}" placeholder="如 test30.5">
                      </label>
                      <label class="field" style="flex:1 1 240px;margin:0">
                          <span>CDN 导入地址</span>
                          <input type="text" data-us-url value="${esc(us.importUrl || '')}" placeholder="https://gcore.jsdelivr.net/gh/AlbusKen/shujuku@版本/index.js">
                      </label>
                      <button type="button" class="mini-btn primary" data-us-save style="height:30px">保存脚本版本</button>
                  </div>
              </div>`
            : '';

        await modal(
            '数据库管理与功能开关',
            `<div class="db-segment" style="margin-bottom:10px">
                <div>当前运行形态：<strong data-rt-label>${esc(rt.label || caps.message || '未知')}</strong></div>
            </div>` +
                usSectionHtml +
                '<p class="muted" style="margin-top:0">即使某功能在数据库中处于关闭状态，依然可在工作台编辑并保存其预设/提示词；也可在此直接启停各模块总开关。</p>' +
                '<div class="feature-toggle-grid">' +
                FEATURE_LABELS.map(
                    ([k, label]) =>
                        `<div class="feature-row"><span>${esc(label)}</span><label class="mini-switch"><input type="checkbox" data-ft-key="${k}" ${f[k] ? 'checked' : ''}><span></span></label></div>`,
                ).join('') +
                '</div>',
            {
                wide: Boolean(us),
                submit: null,
                onMount(dialog) {
                    const verInp = $('[data-us-ver]', dialog);
                    const urlInp = $('[data-us-url]', dialog);
                    const enInp = $('[data-us-enabled]', dialog);
                    const saveBtn = $('[data-us-save]', dialog);
                    const rtLabel = $('[data-rt-label]', dialog);

                    if (verInp && urlInp) {
                        verInp.oninput = () => {
                            const v = verInp.value.trim().replace(/^@+/, '');
                            if (!v) return;
                            const cur = urlInp.value.trim();
                            if (!cur || /preset-worldbook-workbench\/runtime\/shujuku/i.test(cur)) {
                                urlInp.value = `https://gcore.jsdelivr.net/gh/AlbusKen/shujuku@${v}/index.js`;
                            } else if (/\/shujuku@[^/'"?#]+\//i.test(cur)) {
                                urlInp.value = cur.replace(/(\/shujuku@)[^/'"?#]+(\/)/i, `$1${v}$2`);
                            }
                        };
                    }

                    const pushUserscriptPatch = async (patch, tip) => {
                        const res = await dbCall('updateUserscript', { scriptId: us?.id || '', ...patch });
                        if (res.needsReload) ctxApi.markNeedsReload();
                        const nextCaps = await dbCall('capabilities');
                        ctxApi.setDbCaps(nextCaps);
                        if (rtLabel && nextCaps.runtime?.label) rtLabel.textContent = nextCaps.runtime.label;
                        if (verInp && nextCaps.runtime?.userscript) {
                            verInp.value = nextCaps.runtime.userscript.versionTag || '';
                        }
                        if (urlInp && nextCaps.runtime?.userscript) {
                            urlInp.value = nextCaps.runtime.userscript.importUrl || '';
                        }
                        ctxApi.refreshView();
                        notify(tip + (res.hotReloaded ? '（酒馆助手已热重载脚本）' : '（刷新酒馆后生效）'));
                    };

                    if (enInp) {
                        enInp.onchange = run(async () => {
                            await pushUserscriptPatch(
                                { enabled: enInp.checked },
                                enInp.checked ? '已启用酒馆助手数据库脚本' : '已停用酒馆助手数据库脚本',
                            );
                        });
                    }

                    if (saveBtn) {
                        saveBtn.onclick = run(async () => {
                            const versionTag = verInp?.value?.trim() || '';
                            const importUrl = urlInp?.value?.trim() || '';
                            if (!versionTag && !importUrl) throw Error('请填写版本号或导入地址');
                            await pushUserscriptPatch({ versionTag, importUrl }, '数据库脚本版本已保存');
                        });
                    }

                    for (const inp of $$('[data-ft-key]', dialog)) {
                        inp.onchange = run(async () => {
                            const res = await dbCall('toggleFeature', {
                                key: inp.dataset.ftKey,
                                value: inp.checked,
                            });
                            if (res.needsReload) ctxApi.markNeedsReload();
                            const nextCaps = await dbCall('capabilities');
                            ctxApi.setDbCaps(nextCaps);
                            ctxApi.refreshView();
                            const labelText =
                                FEATURE_LABELS.find(([k]) => k === inp.dataset.ftKey)?.[1] || inp.dataset.ftKey;
                            notify((inp.checked ? '已开启：' : '已关闭：') + labelText);
                        });
                    }
                },
            },
        );
    }

    async function openDbRunConfig(d) {
        const kind = d?.kind && isDatabaseKind(d.kind) && !isPromptKind(d.kind) ? d.kind : 'plot';
        const rec = await dbCall('readSettings', { kind });
        const v0 = rec.value || {};
        const apiChoices = [['', '跟随默认'], ...(rec.apiPresetNames || []).map((n) => [n, n])];
        let body = '';
        if (kind === 'plot') {
            body =
                field('enabled', '启用剧情推进', Boolean(v0.enabled), 'checkbox') +
                field('plotApiPreset', 'API 预设', v0.plotApiPreset || '', 'select', { choices: apiChoices }) +
                field('minLength', '最小长度', v0.minLength ?? 0, 'number') +
                field('contextTurnCount', '上下文轮数', v0.contextTurnCount ?? 6, 'number') +
                field('extractTags', '提取标签', v0.extractTags || '', 'text') +
                field('extractInjectTags', '注入标签', v0.extractInjectTags || '', 'text');
        } else if (kind === 'tableTemplate') {
            body =
                field('autoUpdateEnabled', '启用自动填表', Boolean(v0.autoUpdateEnabled), 'checkbox') +
                field('tableApiPreset', 'API 预设', v0.tableApiPreset || '', 'select', { choices: apiChoices }) +
                field('autoUpdateThreshold', '触发阈值', v0.autoUpdateThreshold ?? 3, 'number') +
                field('autoUpdateFrequency', '更新频率', v0.autoUpdateFrequency ?? 1, 'number') +
                field('updateBatchSize', '批处理大小', v0.updateBatchSize ?? 2, 'number') +
                field('tableFillMinResponseLength', '填表最小输出字符', v0.tableFillMinResponseLength ?? 0, 'number') +
                field('standardizedTableFillEnabled', '标准化填表', Boolean(v0.standardizedTableFillEnabled), 'checkbox') +
                field('strictJsonTableFillEnabled', '严格 JSON 填表', Boolean(v0.strictJsonTableFillEnabled), 'checkbox');
        } else {
            body =
                field('enabled', '启用正文替换', Boolean(v0.enabled), 'checkbox') +
                field('apiPreset', 'API 预设', v0.apiPreset || '', 'select', { choices: apiChoices }) +
                field('seamlessMode', '无感模式', Boolean(v0.seamlessMode), 'checkbox') +
                field('autoApply', '自动应用', Boolean(v0.autoApply), 'checkbox') +
                field('showDiff', '显示差异', Boolean(v0.showDiff), 'checkbox') +
                field('minLength', '最小长度', v0.minLength ?? 0, 'number') +
                field('maxOptimizations', '最大优化次数', v0.maxOptimizations ?? 1, 'number') +
                field('loopCount', '循环次数', v0.loopCount ?? 1, 'number') +
                field('retryCount', '重试次数', v0.retryCount ?? 2, 'number') +
                field('extractTags', '提取标签', v0.extractTags || '', 'text') +
                field('excludeTags', '排除标签', v0.excludeTags || '', 'text');
        }
        const res = await modal('数据库运行配置 · ' + KIND_LABEL[kind], body, { submit: '保存运行配置' });
        if (!res) return;
        const saved = await dbCall('saveSettings', { kind, value: res });
        ctxApi.addReceipt(saved, '运行配置 · ' + KIND_LABEL[kind]);
        if (saved.needsReload) ctxApi.markNeedsReload();
        notify('运行配置已保存');
    }

    async function globalFindReplace(d) {
        if (!d) throw Error('请先打开文档');
        if (isDatabaseKind(d.kind)) {
            const base = fingerprint(d.raw);
            await modal(
                '全局查找替换 · ' + d.name,
                field('scope', '范围', 'all', 'select', {
                    choices: [
                        ['all', '当前文档全部条目'],
                        ['selected', '仅已选条目'],
                    ],
                }) +
                    field('search', '查找', '', 'textarea', { rows: 3, required: true }) +
                    field('replace', '替换为', '', 'textarea', { rows: 3 }) +
                    '<div class="row">' +
                    field('regex', '正则', false, 'checkbox') +
                    field('caseSensitive', '区分大小写', false, 'checkbox') +
                    field('extended', '转义(\\n/\\t)', false, 'checkbox') +
                    '</div>' +
                    field('content', '替换正文与规则', true, 'checkbox') +
                    (['plot', 'tableTemplate'].includes(d.kind) ? field('inName', '同时替换名称', false, 'checkbox') : ''),
                {
                    wide: true,
                    submit: '预览并替换',
                    onSubmit: async (opts) => {
                        if (fingerprint(d.raw) !== base) throw Error('草稿已变化');
                        const plan = planDatabaseReplacement(d, opts);
                        if (!plan.changes.length) {
                            notify('没有匹配项');
                            return false;
                        }
                        const ok = await modal(
                            '确认替换（' + plan.matches + ' 处）',
                            plan.changes
                                .map((c, i) => {
                                    const diff = renderInlineDiffHtml(c.before, c.after);
                                    return `<details open><summary><input type="checkbox" name="r${i}" checked> ${esc(c.name)} · ${esc(c.label)}（${c.hits}处）</summary><div class="pww-diff-box">${diff.html}</div></details>`;
                                })
                                .join(''),
                            { wide: true, submit: '应用替换到草稿' },
                        );
                        if (!ok) return false;
                        const indices = plan.changes.map((_, i) => i).filter((i) => ok['r' + i]);
                        const count = applyDatabaseReplacement(d, plan, indices);
                        ctxApi.markMutated(d);
                        notify('已替换 ' + count + ' 个字段到草稿');
                        return true;
                    },
                },
            );
            return;
        }
        const v = await modal(
            '全局查找替换 · ' + d.name,
            field('search', '查找', '', 'textarea', { rows: 2, required: true }) +
                field('replace', '替换为', '', 'textarea', { rows: 2 }) +
                '<div class="check-grid">' +
                field('regex', '正则', false, 'checkbox') +
                field('caseSensitive', '区分大小写', false, 'checkbox') +
                field('extended', '转义(\\n/\\t)', false, 'checkbox') +
                (d.kind !== 'character' ? field('inName', '含名称', false, 'checkbox') : '') +
                (d.kind === 'worldbook' ? field('inKeys', '含关键词', false, 'checkbox') : '') +
                '</div>',
            { submit: '预览替换' },
        );
        if (!v) return;
        const temp = { ...d, raw: clone(d.raw) };
        const ids = d.selected.length ? d.selected : entries(d).map((e) => e.id);
        transformEntries(temp, 'replace', { ...v, ids });
        const diff = renderInlineDiffHtml(
            entries(d)
                .map((e) => `## ${e.name}\n${e.content}`)
                .join('\n\n'),
            entries(temp)
                .map((e) => `## ${e.name}\n${e.content}`)
                .join('\n\n'),
        );
        if (!diff.changedCount) {
            notify('没有需要替换的匹配内容');
            return;
        }
        const ok = await modal(
            '确认全局替换（' + diff.changedCount + ' 行变化）',
            `<div class="pww-diff-box">${diff.html}</div>`,
            { wide: true, submit: '应用到草稿' },
        );
        if (!ok) return;
        commit(d, '全局查找替换', () => {
            d.raw = clone(temp.raw);
        });
        ctxApi.markMutated(d);
        notify('已完成全局替换到草稿');
    }

    async function openToolsDialog(d) {
        if (!d || !isDatabaseKind(d.kind)) return;
        if (isPromptKind(d.kind)) {
            const v = await modal(
                '恢复内置默认提示词',
                field('group', '恢复范围', '', 'select', {
                    choices: [['', '整套提示词'], ...Object.keys(d.raw.groups).map((k) => [k, prompts.groupLabel(k)])],
                }),
                { submit: '恢复到草稿' },
            );
            if (!v) return;
            const def = await dbCall('defaults', { kind: d.kind });
            commit(d, '恢复内置默认', () => {
                if (v.group) d.raw.groups[v.group] = clone(def.groups[v.group]);
                else d.raw.groups = clone(def.groups);
                d.unitIds = {};
                prompts.ensureIds(d);
            });
            ctxApi.markMutated(d);
            notify('已恢复默认到草稿');
            return;
        }
        return openDbRunConfig(d);
    }

    async function compareAllDialog(left, right) {
        if (!left || !right) throw Error('请先在对比模式选择两份文档');
        if (left.kind !== right.kind) throw Error('全本比对要求两侧文档类型相同');
        const pairs = pairEntries(left, right);
        const v = await modal(
            `全本比对 · ${left.name} → ${right.name}`,
            '<div class="row"><button type="button" data-sel-diff>仅勾选差异项</button></div>' +
                pairs
                    .map(
                        (p, i) =>
                            `<label class="compare-row"><span><input type="checkbox" name="p${i}" ${p.status !== 'same' ? 'checked' : ''}> ${esc((p.left?.name || '（无）') + ' → ' + (p.right?.name || '（无）'))}</span><span class="badge">${esc(p.status)}</span></label>`,
                    )
                    .join('') +
                field('mode', '批量迁移操作', 'content', 'select', {
                    choices: [
                        ['content', '覆盖右侧正文'],
                        ['keywords', '覆盖关键词'],
                        ['settings', '覆盖设置'],
                        ['all', '覆盖整条'],
                        ['add', '补入右侧缺失条目'],
                        ['remove', '删除右侧多余条目'],
                    ],
                }),
            {
                wide: true,
                submit: '应用到右侧草稿',
                onMount(m) {
                    $('[data-sel-diff]', m).onclick = () => {
                        for (const el of $$('[name^="p"]', m))
                            el.checked = pairs[Number(el.name.slice(1))].status !== 'same';
                    };
                },
            },
        );
        if (!v) return;
        commit(right, '全本比对批量迁移', () => {
            pairs.forEach((p, i) => {
                if (!v['p' + i]) return;
                if (v.mode === 'add' && p.left && !p.right) transfer(left, right, [p.left.id]);
                else if (v.mode === 'remove' && !p.left && p.right) removeEntries(right, [p.right.id]);
                else if (p.left && p.right && !['add', 'remove'].includes(v.mode))
                    overwriteEntry(left, right, p.left.id, p.right.id, v.mode);
            });
        });
        ctxApi.markMutated(right);
        notify('全本比对迁移已应用到右侧草稿');
    }

    async function exportDraft(d) {
        if (!d) throw Error('没有活动文档');
        if (d.kind === 'character') {
            if (!d.avatar) {
                download(d.name + '.json', d.raw);
                return;
            }
            const v = await modal(
                '导出角色卡 · ' + d.name,
                field('fmt', '导出格式', 'png', 'select', {
                    choices: [
                        ['png', 'PNG 角色卡（含头像图与完整 V2 数据，推荐）'],
                        ['json', 'JSON 文件（仅文本结构）'],
                    ],
                }) +
                    (dirty(d)
                        ? '<p class="muted">提示：当前草稿有未保存修改；导出 PNG 会读取已保存卡文件，建议先保存后再导出。</p>'
                        : ''),
                { submit: '导出' },
            );
            if (!v) return;
            if (v.fmt === 'json') {
                download(d.name + '.json', d.raw);
                return;
            }
            const res = await charCall('export', { avatar: d.avatar, format: 'png' });
            downloadBase64(res.fileName || d.name + '.png', res.dataBase64, 'image/png');
            notify('已导出 PNG 角色卡：' + (res.fileName || d.name + '.png'));
            return;
        }
        if (d.kind === 'worldbook') {
            const v = await modal(
                '导出世界书',
                field('fmt', '导出格式', 'json', 'select', {
                    choices: [
                        ['json', '完整原生 JSON（推荐）'],
                        ['yaml', 'YAML 兼容格式'],
                    ],
                }),
                { submit: '导出' },
            );
            if (!v) return;
            if (v.fmt === 'yaml') {
                const yml = await yamlString(entries(d).map((e) => yamlEntry(e.raw)));
                download(d.name + '.yaml', yml, 'text/yaml');
                return;
            }
        }
        download(d.name + '.json', d.raw);
    }

    async function editFoldersDialog(d) {
        if (!d || isDatabaseKind(d.kind)) return;
        const getF = () =>
            d.kind === 'worldbook'
                ? folderMeta(d.raw).folders
                : d.raw.extensions?.presetWorldbookWorkbench?.folders || [];
        const v = await modal(
            '新建分组',
            `<p class="muted">当前已有 ${getF().length} 个分组。</p>` +
                field('name', '新分组名称', '', 'text', { required: true }),
            { submit: '创建分组' },
        );
        if (!v) return;
        commit(d, '创建分组', () => {
            if (d.kind === 'worldbook') {
                const m = folderMeta(d.raw);
                m.folders.push({ id: uuid(), name: v.name.trim() });
                writeFolderMeta(d.raw, m);
            } else {
                d.raw.extensions ||= {};
                d.raw.extensions.presetWorldbookWorkbench ||= { folders: [], groups: {} };
                d.raw.extensions.presetWorldbookWorkbench.folders.push({ id: uuid(), name: v.name.trim() });
            }
        });
        ctxApi.markMutated(d);
        notify('已创建分组「' + v.name.trim() + '」');
    }

    async function openBindingsDialog(d) {
        if (!d || d.kind !== 'worldbook' || !d.sourceName) throw Error('请先保存世界书后再管理绑定');
        let l = ctxApi.runtime().lists || {};
        try {
            l = await rpc('documents.list');
            ctxApi.runtime().lists = l;
        } catch {}
        const name = d.sourceName;
        const info = describeWorldbookBinding(l, name);
        const charRowsHtml = info.characters.length
            ? info.characters
                  .map((c) => {
                      const roleTag = c.primary && c.auxiliary ? '主+附' : c.primary ? '主世界书' : '附加世界书';
                      return `<div class="settings-row">
                          <span>
                              <strong>${esc(c.name)}</strong>
                              <span class="badge">${esc(roleTag)}</span>
                              ${c.isCurrent ? '<span class="badge badge-live">当前角色</span>' : ''}
                          </span>
                          <button type="button" class="mini-btn" data-jump-char="${esc(c.avatar)}">打开角色卡</button>
                      </div>`;
                  })
                  .join('')
            : '';
        const personaRowsHtml = info.personas.length
            ? info.personas
                  .map(
                      (p) => `<div class="settings-row">
                          <span>
                              <strong>${esc(p.name)}</strong>
                              <span class="badge">用户人设</span>
                              ${p.isCurrent ? '<span class="badge badge-live">当前人设</span>' : ''}
                          </span>
                      </div>`,
                  )
                  .join('')
            : '';
        const refCardBody =
            charRowsHtml || personaRowsHtml
                ? `<div class="entry-list" style="max-height:200px;overflow:auto">${charRowsHtml}${personaRowsHtml}</div>`
                : `<p class="muted" style="margin:0">${
                      info.isBound
                          ? '当前仅绑定于全局世界书或当前聊天，未被任何角色卡或用户人设单独绑定。'
                          : '当前没有任何全局、角色卡、用户人设或当前聊天绑定此世界书。'
                  }</p>`;

        let jumpAvatar = '';
        const v = await modal(
            '世界书绑定 · ' + name,
            `<p class="muted" style="margin-top:0">当前对话角色：<strong>${esc(l.characterName || '未打开角色')}</strong></p>` +
                field('global', '全局世界书', (l.global || []).includes(name), 'checkbox') +
                field('chat', '当前聊天世界书', l.chatWorld === name, 'checkbox') +
                field('primary', '当前角色主世界书', l.mainWorld === name, 'checkbox') +
                field('auxiliary', '当前角色附加世界书', (l.auxiliary || []).includes(name), 'checkbox') +
                `<div class="settings-card" style="margin-top:10px">
                    <div class="settings-card-head">
                        <strong>全库绑定引用明细</strong>
                        <span class="badge ${info.badgeKind === 'live' ? 'badge-live' : info.badgeKind === 'bound' ? 'badge-bound' : 'badge-unbound'}">${esc(info.badgeText)}</span>
                    </div>
                    ${refCardBody}
                </div>`,
            {
                submit: '更新绑定',
                onMount(dialog, close) {
                    for (const btn of $$('[data-jump-char]', dialog)) {
                        btn.onclick = () => {
                            jumpAvatar = btn.dataset.jumpChar || '';
                            close(null);
                        };
                    }
                },
            },
        );
        if (jumpAvatar) {
            await openExistingTab('character', jumpAvatar);
            return;
        }
        if (!v) return;
        let nextLists = l;
        for (const [target, cur, next] of [
            ['global', (l.global || []).includes(name), v.global],
            ['chat', l.chatWorld === name, v.chat],
            ['primary', l.mainWorld === name, v.primary],
            ['auxiliary', (l.auxiliary || []).includes(name), v.auxiliary],
        ]) {
            if (cur !== next) nextLists = await rpc('world.bind', { name, target, remove: !next });
        }
        ctxApi.runtime().lists = nextLists;
        ctxApi.refreshView();
        notify('绑定已更新');
    }

    async function openPresetParamsDialog(d) {
        if (!d || d.kind !== 'preset') throw Error('仅预设文档支持修改采样与全局参数');
        const r = d.raw || {};
        const rangeField = (name, label, val, { min, max, step = 0.01 }) => {
            const num = val ?? min;
            const clamped = Math.min(max, Math.max(min, Number(num) || 0));
            return `<div class="field">
                <label><span>${esc(label)}</span></label>
                <div class="range-pair">
                    <input type="range" data-range-for="${esc(name)}" min="${min}" max="${max}" step="${step}" value="${esc(clamped)}">
                    <input type="number" name="${esc(name)}" data-type="number" min="${min}" step="any" value="${esc(num)}">
                </div>
            </div>`;
        };
        const postfixEncode = (v) =>
            v === ' ' ? 'space' : v === '\n' ? 'nl' : v === '\n\n' ? 'nl2' : 'none';
        const postfixDecode = (k) =>
            ({ space: ' ', nl: '\n', nl2: '\n\n', none: '' })[k] ?? '';

        const bodyHtml = `
            <section class="settings-card">
                <div class="settings-card-head">
                    <strong>上下文与采样参数</strong>
                    <span class="muted">滑块与右侧数字框实时联动，支持手动输入更大数值</span>
                </div>
                <div class="inspector-grid">
                    ${rangeField('openai_max_context', '上下文长度 (tokens)', r.openai_max_context ?? 4095, { min: 512, max: 200000, step: 128 })}
                    ${rangeField('openai_max_tokens', '最大回复长度 (tokens)', r.openai_max_tokens ?? 300, { min: 1, max: 32768, step: 16 })}
                    ${rangeField('temperature', '温度 (Temperature)', r.temperature ?? 1.0, { min: 0, max: 2, step: 0.01 })}
                    ${rangeField('top_p', 'Top P', r.top_p ?? 1.0, { min: 0, max: 1, step: 0.01 })}
                    ${rangeField('top_k', 'Top K', r.top_k ?? 0, { min: 0, max: 500, step: 1 })}
                    ${rangeField('frequency_penalty', '频率惩罚 (Frequency Penalty)', r.frequency_penalty ?? 0, { min: -2, max: 2, step: 0.01 })}
                    ${rangeField('presence_penalty', '存在惩罚 (Presence Penalty)', r.presence_penalty ?? 0, { min: -2, max: 2, step: 0.01 })}
                    ${rangeField('repetition_penalty', '重复惩罚 (Repetition Penalty)', r.repetition_penalty ?? 1, { min: 1, max: 2, step: 0.01 })}
                    ${rangeField('min_p', 'Min P', r.min_p ?? 0, { min: 0, max: 1, step: 0.001 })}
                    ${rangeField('top_a', 'Top A', r.top_a ?? 0, { min: 0, max: 1, step: 0.001 })}
                    ${field('seed', '随机种子 Seed（-1 为随机）', r.seed ?? -1, 'number')}
                    ${field('n', '每次生成回复数 (n)', r.n ?? 1, 'number')}
                </div>
                <div class="check-grid">
                    ${field('max_context_unlocked', '解锁最大上下文上限', Boolean(r.max_context_unlocked), 'checkbox')}
                </div>
            </section>

            <section class="settings-card">
                <div class="settings-card-head"><strong>流式、推理与请求行为</strong></div>
                <div class="check-grid">
                    ${field('stream_openai', '流式传输 (Streaming)', Boolean(r.stream_openai), 'checkbox')}
                    ${field('show_thoughts', '请求模型思考过程', r.show_thoughts !== false, 'checkbox')}
                    ${field('squash_system_messages', '合并连续系统消息', Boolean(r.squash_system_messages), 'checkbox')}
                    ${field('use_sysprompt', '使用系统提示词 (Claude/Gemini)', Boolean(r.use_sysprompt), 'checkbox')}
                    ${field('continue_prefill', '继续预填充 (Continue Prefill)', Boolean(r.continue_prefill), 'checkbox')}
                    ${field('function_calling', '启用函数调用', Boolean(r.function_calling), 'checkbox')}
                    ${field('enable_web_search', '启用联网搜索', Boolean(r.enable_web_search), 'checkbox')}
                    ${field('media_inlining', '发送内联媒体', r.media_inlining !== false, 'checkbox')}
                    ${field('request_images', '请求内联图片', Boolean(r.request_images), 'checkbox')}
                </div>
                <div class="inspector-grid">
                    ${field('reasoning_effort', '思考强度 (Reasoning Effort)', r.reasoning_effort || 'auto', 'select', {
                        choices: [
                            ['auto', 'Auto'],
                            ['min', 'Minimum'],
                            ['low', 'Low'],
                            ['medium', 'Medium'],
                            ['high', 'High'],
                            ['max', 'Maximum'],
                        ],
                    })}
                    ${field('verbosity', '输出详略度 (Verbosity)', r.verbosity || 'auto', 'select', {
                        choices: [
                            ['auto', 'Auto'],
                            ['low', 'Low'],
                            ['medium', 'Medium'],
                            ['high', 'High'],
                        ],
                    })}
                    ${field('custom_prompt_post_processing', '提示词后处理', r.custom_prompt_post_processing ?? '', 'select', {
                        choices: [
                            ['', '无 (None)'],
                            ['merge_tools', '合并连续角色（含工具）'],
                            ['semi_tools', '半严格交替（含工具）'],
                            ['strict_tools', '严格交替（含工具）'],
                            ['merge', '合并连续角色（无工具）'],
                            ['semi', '半严格交替（无工具）'],
                            ['strict', '严格交替（无工具）'],
                            ['single', '单条用户消息（无工具）'],
                        ],
                    })}
                    ${field('names_behavior', '角色名行为', String(r.names_behavior ?? 0), 'select', {
                        choices: [
                            ['-1', '不添加 (-1)'],
                            ['0', '默认 (0)'],
                            ['1', 'Completion 对象 (1)'],
                            ['2', '消息正文前缀 (2)'],
                        ],
                    })}
                    ${field('continue_postfix', '继续后缀', postfixEncode(r.continue_postfix ?? ' '), 'select', {
                        choices: [
                            ['none', '无'],
                            ['space', '空格'],
                            ['nl', '换行'],
                            ['nl2', '双换行'],
                        ],
                    })}
                    ${field('tool_call_recurse_limit', '工具调用递归上限', r.tool_call_recurse_limit ?? 5, 'number')}
                    ${field('tool_reasoning_mode', '交错思考模式', r.tool_reasoning_mode || 'disabled', 'select', {
                        choices: [
                            ['disabled', '关闭'],
                            ['since_last_user', '自上次用户消息'],
                            ['active_chain', '当前工具链'],
                        ],
                    })}
                    ${field('inline_image_quality', '内联图片质量', r.inline_image_quality || 'auto', 'select', {
                        choices: [
                            ['auto', 'Auto'],
                            ['low', 'Low'],
                            ['high', 'High'],
                        ],
                    })}
                    ${field('openrouter_middleout', 'OpenRouter Middle-out', r.openrouter_middleout || 'on', 'select', {
                        choices: [
                            ['auto', 'Auto'],
                            ['on', '允许 (Allow)'],
                            ['off', '禁止 (Forbid)'],
                        ],
                    })}
                </div>
            </section>

            <details class="insp-fold">
                <summary>辅助提示词、预填充与格式模板</summary>
                <div class="inspector-grid" style="margin-top:8px">
                    ${field('assistant_prefill', '助手预填充 (Assistant Prefill)', r.assistant_prefill || '', 'textarea', { rows: 2 })}
                    ${field('assistant_impersonation', '扮演预填充 (Impersonation Prefill)', r.assistant_impersonation || '', 'textarea', { rows: 2 })}
                    ${field('impersonation_prompt', '扮演提示词 (Impersonation)', r.impersonation_prompt || '', 'textarea', { rows: 2 })}
                    ${field('continue_nudge_prompt', '继续轻推提示词 (Continue Nudge)', r.continue_nudge_prompt || '', 'textarea', { rows: 2 })}
                    ${field('group_nudge_prompt', '群聊轻推提示词 (Group Nudge)', r.group_nudge_prompt || '', 'textarea', { rows: 2 })}
                    ${field('send_if_empty', '空消息替换文本', r.send_if_empty || '', 'textarea', { rows: 2 })}
                    ${field('new_chat_prompt', '新聊天提示词', r.new_chat_prompt || '', 'textarea', { rows: 2 })}
                    ${field('new_group_chat_prompt', '新群聊提示词', r.new_group_chat_prompt || '', 'textarea', { rows: 2 })}
                    ${field('new_example_chat_prompt', '新示例对话提示词', r.new_example_chat_prompt || '', 'textarea', { rows: 2 })}
                    ${field('wi_format', '世界书格式模板 (wi_format)', r.wi_format || '', 'textarea', { rows: 2 })}
                    ${field('scenario_format', '场景格式模板 (scenario_format)', r.scenario_format || '', 'textarea', { rows: 2 })}
                    ${field('personality_format', '性格格式模板 (personality_format)', r.personality_format || '', 'textarea', { rows: 2 })}
                </div>
            </details>`;

        const v = await modal('预设采样与全局参数 · ' + d.name, bodyHtml, {
            wide: true,
            submit: '应用到草稿',
            onMount(dialog) {
                for (const slider of $$('[data-range-for]', dialog)) {
                    const target = $(`[name="${CSS.escape(slider.dataset.rangeFor)}"]`, dialog);
                    if (!target) continue;
                    slider.addEventListener('input', () => {
                        target.value = slider.value;
                    });
                    target.addEventListener('input', () => {
                        const val = Number(target.value);
                        if (!Number.isNaN(val)) {
                            const min = Number(slider.min);
                            const max = Number(slider.max);
                            slider.value = String(Math.min(max, Math.max(min, val)));
                        }
                    });
                }
            },
        });
        if (!v) return;
        commit(d, '修改预设采样与全局参数', () => {
            const numKeys = [
                'openai_max_context',
                'openai_max_tokens',
                'temperature',
                'top_p',
                'top_k',
                'frequency_penalty',
                'presence_penalty',
                'repetition_penalty',
                'min_p',
                'top_a',
                'seed',
                'n',
                'tool_call_recurse_limit',
            ];
            for (const k of numKeys) {
                if (v[k] !== null && v[k] !== undefined && !Number.isNaN(v[k])) {
                    d.raw[k] = Number(v[k]);
                }
            }
            d.raw.names_behavior = Number(v.names_behavior ?? 0);
            d.raw.continue_postfix = postfixDecode(v.continue_postfix);
            const boolKeys = [
                'max_context_unlocked',
                'stream_openai',
                'show_thoughts',
                'squash_system_messages',
                'use_sysprompt',
                'continue_prefill',
                'function_calling',
                'enable_web_search',
                'media_inlining',
                'request_images',
            ];
            for (const k of boolKeys) d.raw[k] = Boolean(v[k]);
            const strKeys = [
                'reasoning_effort',
                'verbosity',
                'custom_prompt_post_processing',
                'tool_reasoning_mode',
                'inline_image_quality',
                'openrouter_middleout',
                'assistant_prefill',
                'assistant_impersonation',
                'impersonation_prompt',
                'continue_nudge_prompt',
                'group_nudge_prompt',
                'send_if_empty',
                'new_chat_prompt',
                'new_group_chat_prompt',
                'new_example_chat_prompt',
                'wi_format',
                'scenario_format',
                'personality_format',
            ];
            for (const k of strKeys) {
                if (v[k] !== undefined) d.raw[k] = String(v[k]);
            }
        });
        ctxApi.markMutated(d);
        notify('预设采样与全局参数已写入草稿（记得点击保存并应用）');
    }

    async function tokenStatsDialog(d) {
        if (!d) throw Error('没有活动文档');
        const list = entries(d);
        const estTok = (text) => (text ? Math.ceil(String(text).length / 3) : 0);

        if (d.kind === 'character') {
            const permanentIds = new Set([
                'description',
                'personality',
                'scenario',
                'mes_example',
                'system_prompt',
                'post_history_instructions',
                'depth_prompt',
            ]);
            const altCount = list.filter((e) => e.isAltGreeting).length;
            const rows = list.map((e, idx) => ({
                idx,
                id: e.id,
                name: e.name || '未命名字段',
                chars: (e.content || '').length,
                content: e.content || '',
                est: estTok(e.content),
                isPerm: permanentIds.has(e.id),
                isFirst: e.id === 'first_mes',
            }));
            const sumChars = (pred) => rows.reduce((s, r) => (pred(r) ? s + r.chars : s), 0);
            const sumEst = (pred) => rows.reduce((s, r) => (pred(r) ? s + r.est : s), 0);

            const bodyHtml = `
                <div class="settings-card">
                    <div class="settings-card-head">
                        <strong>汇总概览</strong>
                        <span class="muted" data-tok-status>正在精确计算 Token…</span>
                    </div>
                    <div class="settings-row">
                        <span class="tok-label">永久提示词（每轮注入）</span>
                        <span class="tok-val"><strong data-tok-sum="perm">≈ ${sumEst((r) => r.isPerm).toLocaleString()}</strong> tok · ${sumChars((r) => r.isPerm).toLocaleString()} 字</span>
                    </div>
                    <div class="settings-row">
                        <span class="tok-label">主开场白</span>
                        <span class="tok-val"><strong data-tok-sum="first">≈ ${sumEst((r) => r.isFirst).toLocaleString()}</strong> tok · ${sumChars((r) => r.isFirst).toLocaleString()} 字</span>
                    </div>
                    <div class="settings-row">
                        <span class="tok-label">整卡合计（含 ${altCount} 条备选开场白）</span>
                        <span class="tok-val"><strong data-tok-sum="all">≈ ${sumEst(() => true).toLocaleString()}</strong> tok · ${sumChars(() => true).toLocaleString()} 字</span>
                    </div>
                </div>
                <div class="settings-card">
                    <div class="settings-card-head">
                        <strong>各字段明细</strong>
                        <span class="badge">${rows.length} 项</span>
                    </div>
                    <div class="entry-list tok-detail-list">
                        ${rows
                            .map(
                                (r) =>
                                    `<div class="settings-row">
                                        <span class="tok-label" title="${esc(r.name)}">${esc(r.name)}</span>
                                        <span class="tok-val muted"><span data-tok-item="${r.idx}">≈ ${r.est.toLocaleString()}</span> tok · ${r.chars.toLocaleString()} 字</span>
                                    </div>`,
                            )
                            .join('')}
                    </div>
                </div>`;

            let closed = false;
            await modal('角色卡 Token 与字符统计 · ' + d.name, bodyHtml, {
                wide: true,
                submit: null,
                onMount(dialog) {
                    const statusEl = $('[data-tok-status]', dialog);
                    void (async () => {
                        try {
                            const counts = await rpc('tokens.batch', { texts: rows.map((r) => r.content) });
                            if (closed) return;
                            let permSum = 0;
                            let firstSum = 0;
                            let allSum = 0;
                            rows.forEach((r, i) => {
                                const tok = Number(counts?.[i] ?? r.est) || 0;
                                if (r.isPerm) permSum += tok;
                                if (r.isFirst) firstSum += tok;
                                allSum += tok;
                                const el = $(`[data-tok-item="${r.idx}"]`, dialog);
                                if (el) el.textContent = tok.toLocaleString();
                            });
                            const pEl = $('[data-tok-sum="perm"]', dialog);
                            const fEl = $('[data-tok-sum="first"]', dialog);
                            const aEl = $('[data-tok-sum="all"]', dialog);
                            if (pEl) pEl.textContent = permSum.toLocaleString();
                            if (fEl) fEl.textContent = firstSum.toLocaleString();
                            if (aEl) aEl.textContent = allSum.toLocaleString();
                            if (statusEl) statusEl.textContent = '已完成精确分词';
                        } catch {
                            if (!closed && statusEl) statusEl.textContent = '精确分词不可用，已显示预估值';
                        }
                    })();
                },
            });
            closed = true;
            return;
        }

        const rows = list.map((e, idx) => ({
            idx,
            name: e.name || '未命名条目',
            enabled: Boolean(e.enabled),
            content: e.content || '',
            chars: (e.content || '').length,
            est: estTok(e.content),
        }));
        const enabledRows = rows.filter((r) => r.enabled);
        const enChars = enabledRows.reduce((s, r) => s + r.chars, 0);
        const allChars = rows.reduce((s, r) => s + r.chars, 0);
        const enEst = enabledRows.reduce((s, r) => s + r.est, 0);
        const allEst = rows.reduce((s, r) => s + r.est, 0);

        const bodyHtml = `
            <div class="settings-card">
                <div class="settings-card-head">
                    <strong>汇总概览</strong>
                    <span class="muted" data-tok-status>正在精确计算 Token…</span>
                </div>
                <div class="settings-row">
                    <span class="tok-label">条目总数（已启用 ${enabledRows.length} 条）</span>
                    <span class="tok-val"><strong>${rows.length}</strong> 条</span>
                </div>
                <div class="settings-row">
                    <span class="tok-label">已启用条目合计</span>
                    <span class="tok-val"><strong data-tok-sum="enabled">≈ ${enEst.toLocaleString()}</strong> tok · ${enChars.toLocaleString()} 字</span>
                </div>
                <div class="settings-row">
                    <span class="tok-label">全部条目合计</span>
                    <span class="tok-val"><strong data-tok-sum="all">≈ ${allEst.toLocaleString()}</strong> tok · ${allChars.toLocaleString()} 字</span>
                </div>
            </div>
            <div class="settings-card">
                <div class="settings-card-head">
                    <strong>条目明细</strong>
                    <span class="badge">${rows.length} 项</span>
                </div>
                <div class="entry-list tok-detail-list">
                    ${
                        rows.length
                            ? rows
                                  .map(
                                      (r) =>
                                          `<div class="settings-row ${r.enabled ? '' : 'is-disabled-row'}">
                                              <span class="tok-label" title="${esc(r.name)}">${esc(r.name)}</span>
                                              <span class="tok-val muted"><span data-tok-item="${r.idx}">≈ ${r.est.toLocaleString()}</span> tok · ${r.chars.toLocaleString()} 字</span>
                                          </div>`,
                                  )
                                  .join('')
                            : '<p class="muted" style="margin:0">暂无条目</p>'
                    }
                </div>
            </div>`;

        let closed = false;
        await modal('Token 与字符统计 · ' + d.name, bodyHtml, {
            wide: true,
            submit: null,
            onMount(dialog) {
                const statusEl = $('[data-tok-status]', dialog);
                void (async () => {
                    try {
                        const counts = await rpc('tokens.batch', { texts: rows.map((r) => r.content) });
                        if (closed) return;
                        let enSum = 0;
                        let allSum = 0;
                        rows.forEach((r, i) => {
                            const tok = Number(counts?.[i] ?? r.est) || 0;
                            if (r.enabled) enSum += tok;
                            allSum += tok;
                            const el = $(`[data-tok-item="${r.idx}"]`, dialog);
                            if (el) el.textContent = tok.toLocaleString();
                        });
                        const eEl = $('[data-tok-sum="enabled"]', dialog);
                        const aEl = $('[data-tok-sum="all"]', dialog);
                        if (eEl) eEl.textContent = enSum.toLocaleString();
                        if (aEl) aEl.textContent = allSum.toLocaleString();
                        if (statusEl) statusEl.textContent = '已完成精确分词';
                    } catch {
                        if (!closed && statusEl) statusEl.textContent = '精确分词不可用，已显示预估值';
                    }
                })();
            },
        });
        closed = true;
    }

    async function changeCharacterAvatar(d) {
        if (!d || d.kind !== 'character' || !d.avatar) throw Error('请先保存角色卡后再更换头像图片');
        const file = await pickFile('.png,.jpg,.jpeg,.webp,.gif');
        if (!file) return;
        const dataBase64 = await fileToBase64(file);
        const res = await charCall('editAvatar', {
            avatar: d.avatar,
            fileName: file.name,
            mimeType: file.type || 'image/png',
            dataBase64,
        });
        d.avatarVersion = res.avatarVersion || Date.now();
        ctxApi.bumpAvatarVersion?.(d.avatar, d.avatarVersion);
        ctxApi.refreshView();
        notify('角色卡图片已更新');
    }

    async function openCharacterWorldBindingsDialog(d) {
        if (!d || d.kind !== 'character' || !d.avatar) throw Error('请先保存角色卡后再修改世界书绑定');
        const lists = ctxApi.runtime().lists || { worldbooks: [] };
        const worlds = lists.worldbooks || [];
        const curPrimary = d.raw?.data?.extensions?.world || '';
        const curAux = new Set(d.charAuxWorlds || []);
        const choices = [['', '（未绑定主世界书）'], ...worlds.map((w) => [w, w])];

        const v = await modal(
            '修改绑定世界书 · ' + d.name,
            field('primaryWorld', '角色主世界书 (data.extensions.world)', curPrimary, 'select', { choices }) +
                `<div class="field"><label><span>附加世界书（可多选，当前 ${curAux.size} 本）</span></label>` +
                `<input type="search" data-aux-filter placeholder="搜索附加世界书…" style="width:100%;margin-bottom:4px">` +
                `<div class="open-picker-list" data-aux-list style="max-height:220px">` +
                (worlds.length
                    ? worlds
                          .map(
                              (w, i) =>
                                  `<label class="picker-item" data-aux-row="${esc(w.toLowerCase())}">` +
                                  `<input type="checkbox" name="aux_${i}" data-aux-name="${esc(w)}" ${curAux.has(w) ? 'checked' : ''}>` +
                                  `<span class="picker-item-label">${esc(w)}</span></label>`,
                          )
                          .join('')
                    : '<p class="muted" style="padding:8px">暂无可选世界书</p>') +
                `</div></div>`,
            {
                wide: false,
                submit: '保存绑定',
                onMount(dialog) {
                    const f = $('[data-aux-filter]', dialog);
                    if (f) {
                        f.oninput = () => {
                            const q = f.value.trim().toLowerCase();
                            for (const row of $$('[data-aux-row]', dialog)) {
                                row.style.display = !q || row.dataset.auxRow.includes(q) ? '' : 'none';
                            }
                        };
                    }
                },
                onSubmit(val, dialog) {
                    const aux = [...$$('[data-aux-name]', dialog)]
                        .filter((el) => el.checked)
                        .map((el) => el.dataset.auxName);
                    return { primaryWorld: val.primaryWorld || '', auxiliaryWorlds: aux };
                },
            },
        );
        if (!v) return;
        const res = await charCall('setWorldBindings', {
            avatar: d.avatar,
            primaryWorld: v.primaryWorld,
            auxiliaryWorlds: v.auxiliaryWorlds,
        });
        ctxApi.setCharacterCatalog?.(res.list);
        try {
            ctxApi.runtime().lists = await rpc('documents.list');
        } catch {}
        d.raw.data ||= {};
        d.raw.data.extensions ||= {};
        d.raw.data.extensions.world = res.primaryWorld;
        if (d.base?.data?.extensions) d.base.data.extensions.world = res.primaryWorld;
        d.charAuxWorlds = res.auxiliaryWorlds;
        ctxApi.refreshView();
        notify('角色卡世界书绑定已更新');
    }

    async function jumpToCharacterWorldbook(d, preferredBook = '') {
        if (!d || d.kind !== 'character') return;
        const primary = d.raw?.data?.extensions?.world || '';
        const aux = d.charAuxWorlds || [];
        let target = preferredBook || '';
        if (!target) {
            const candidates = [...new Set([primary, ...aux].filter(Boolean))];
            if (!candidates.length) {
                notify('该角色卡尚未绑定世界书，请先点击「绑定世界书」选择一本', true);
                return;
            }
            if (candidates.length === 1) {
                target = candidates[0];
            } else {
                const pick = await modal(
                    '选择要跳转的世界书',
                    field('book', '已绑定的世界书', primary || candidates[0], 'select', {
                        choices: candidates.map((b) => [b, b === primary ? `${b}（主世界书）` : `${b}（附加）`]),
                    }),
                    { submit: '打开世界书' },
                );
                if (!pick) return;
                target = pick.book;
            }
        }
        await openExistingTab('worldbook', target);
    }

    async function openCharacterTagsDialog(d) {
        if (!d || d.kind !== 'character' || !d.avatar) throw Error('请先保存角色卡后再修改标签');
        const cat = ctxApi.characterCatalog?.() || (await charCall('list', { refresh: false }));
        const allTags = cat?.allTags || [];
        const currentSet = new Set(d.charTags || []);
        const cardOnlyTags = (d.raw?.data?.tags || []).filter((t) => !allTags.some((x) => x.name === t));
        const mergedPool = [...new Set([...allTags.map((t) => t.name), ...currentSet, ...cardOnlyTags])];

        const v = await modal(
            '修改角色卡标签 · ' + d.name,
            `<div class="field"><label><span>勾选已有酒馆标签（当前已选 ${currentSet.size} 个）</span></label>` +
                `<input type="search" data-tag-filter placeholder="搜索标签…" style="width:100%;margin-bottom:4px">` +
                `<div class="check-grid open-picker-list" data-tag-list style="max-height:190px;padding:8px">` +
                (mergedPool.length
                    ? mergedPool
                          .map(
                              (t, i) =>
                                  `<label class="check" data-tag-row="${esc(t.toLowerCase())}">` +
                                  `<input type="checkbox" name="tg_${i}" data-tag-name="${esc(t)}" ${currentSet.has(t) ? 'checked' : ''}>${esc(t)}</label>`,
                          )
                          .join('')
                    : '<span class="muted">暂无已有标签，可在下方输入新标签名创建。</span>') +
                `</div></div>` +
                field('newTags', '新增标签（逗号分隔，自动创建到酒馆标签库）', '', 'text') +
                field('syncCardTags', '同时写入角色卡内嵌 data.tags（导出时携带）', true, 'checkbox'),
            {
                wide: false,
                submit: '保存标签',
                onMount(dialog) {
                    const f = $('[data-tag-filter]', dialog);
                    if (f) {
                        f.oninput = () => {
                            const q = f.value.trim().toLowerCase();
                            for (const row of $$('[data-tag-row]', dialog)) {
                                row.style.display = !q || row.dataset.tagRow.includes(q) ? '' : 'none';
                            }
                        };
                    }
                },
                onSubmit(val, dialog) {
                    const picked = [...$$('[data-tag-name]', dialog)]
                        .filter((el) => el.checked)
                        .map((el) => el.dataset.tagName);
                    const added = String(val.newTags || '')
                        .split(/[,，\n]/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                    return {
                        tagNames: [...new Set([...picked, ...added])],
                        syncCardTags: Boolean(val.syncCardTags),
                    };
                },
            },
        );
        if (!v) return;
        const res = await charCall('setTags', {
            avatar: d.avatar,
            tagNames: v.tagNames,
            syncCardTags: v.syncCardTags,
        });
        ctxApi.setCharacterCatalog?.(res.list);
        d.charTags = res.tags;
        if (v.syncCardTags) {
            d.raw.tags = [...res.tags];
            d.raw.data.tags = [...res.tags];
            if (d.base) {
                d.base.tags = [...res.tags];
                if (d.base.data) d.base.data.tags = [...res.tags];
            }
        }
        ctxApi.refreshView();
        notify('角色卡标签已更新（共 ' + res.tags.length + ' 个）');
    }

    async function batchDeleteCharacters(avatars) {
        const list = [...new Set((avatars || []).filter(Boolean))];
        if (!list.length) return false;
        const cat = ctxApi.characterCatalog?.();
        const nameMap = new Map((cat?.items || []).map((c) => [c.avatar, c.name]));
        const v = await modal(
            `批量删除角色卡（共 ${list.length} 张）`,
            `<p>确定永久删除以下 <strong>${list.length}</strong> 张角色卡吗？每张删除前都会自动备份。</p>` +
                `<div class="db-segment" style="max-height:180px;overflow:auto">${list.map((a) => `<div>• ${esc(nameMap.get(a) || a)}</div>`).join('')}</div>` +
                field('deleteChats', '同时删除所选角色卡的全部关联聊天记录（默认不勾选）', false, 'checkbox'),
            { submit: `确认删除 (${list.length})` },
        );
        if (!v) return false;
        const res = await charCall('delete', { avatars: list, deleteChats: Boolean(v.deleteChats) });
        ctxApi.setCharacterCatalog?.(res.list);
        try {
            ctxApi.runtime().lists = await rpc('documents.list');
        } catch {}
        for (const avatar of res.deleted || []) {
            const opened = ctxApi.findTab('character', avatar);
            if (opened) await ctxApi.closeTab(opened.id, true);
        }
        notify(`已批量删除 ${res.deleted.length} 张角色卡（均已自动备份）`);
        return true;
    }

    async function openReceiptsDialog() {
        const list = ctxApi.receipts();
        const backups = ctxApi.backups ? ctxApi.backups() : [];
        const backupHtml = backups.length
            ? backups
                  .slice(0, 40)
                  .map(
                      (b) => `
                  <div class="settings-row">
                      <span><strong>${esc(b.name)}</strong> <span class="badge">${esc(KIND_LABEL[b.kind] || b.kind)}</span> <span class="muted">${esc(new Date(b.at).toLocaleString())}</span></span>
                      <button type="button" class="mini-btn" data-restore-bk="${esc(b.id)}">载入恢复草稿</button>
                  </div>`,
                  )
                  .join('')
            : '<p class="muted" style="margin:0">暂无预设/世界书保存前原件备份。</p>';

        const receiptHtml = list.length
            ? list
                  .map(
                      (r) => `
                  <div class="settings-row">
                      <span><strong>${esc(r.label)}</strong> <span class="muted">${esc(new Date(r.at).toLocaleString())}</span></span>
                      ${r.backup?.path ? `<button type="button" class="mini-btn" data-dl-bk="${esc(r.backup.path)}">下载备份</button>` : ''}
                  </div>`,
                  )
                  .join('')
            : '<p class="muted" style="margin:0">本次会话暂无数据库操作回执。</p>';

        await modal(
            '备份与操作回执',
            `<section class="settings-card">
                <div class="settings-card-head"><strong>预设与世界书原件备份</strong><span class="badge">${backups.length}</span></div>
                <div class="entry-list">${backupHtml}</div>
            </section>
            <section class="settings-card">
                <div class="settings-card-head"><strong>数据库操作回执</strong><span class="badge">${list.length}</span></div>
                <div class="entry-list">${receiptHtml}</div>
            </section>`,
            {
                wide: true,
                submit: null,
                onMount(m, close) {
                    for (const b of $$('[data-restore-bk]', m)) {
                        b.onclick = run(async () => {
                            const v = await rpc('backup.read', { id: b.dataset.restoreBk });
                            if (ctxApi.restoreBackup) await ctxApi.restoreBackup(v);
                            close();
                        });
                    }
                    for (const b of $$('[data-dl-bk]', m)) {
                        b.onclick = run(async () => {
                            const r = await fetch(b.dataset.dlBk, { cache: 'no-store' });
                            if (!r.ok) throw Error('读取备份失败');
                            download(b.dataset.dlBk.split('/').pop(), await r.json());
                        });
                    }
                },
            },
        );
    }

    async function openDocMetaJsonDialog(d) {
        if (!d) return;
        const v = await modal(
            '文档完整 JSON · ' + d.name,
            field('raw', '原始文档 JSON', d.raw, 'json', { rows: 22 }),
            { wide: true, submit: '校验并写入草稿' },
        );
        if (!v) return;
        if (isDatabaseKind(d.kind)) assertSafePatch(v.raw);
        commit(d, '编辑文档完整 JSON', () => {
            d.raw = clone(v.raw);
        });
        ctxApi.markMutated(d);
        notify('文档 JSON 已写入草稿');
    }

    async function batchDeleteLibrary(kind, names) {
        const list = [...new Set((names || []).filter(Boolean))];
        if (!list.length) return false;
        const ok = await modal(
            `批量删除 ${KIND_LABEL[kind] || kind}（共 ${list.length} 项）`,
            `<p>确定永久删除以下 <strong>${list.length}</strong> 项吗？每项删除前都会自动备份。</p>` +
                `<div class="db-segment" style="max-height:180px;overflow:auto">${list.map((n) => `<div>• ${esc(n)}</div>`).join('')}</div>`,
            { submit: `确认删除 (${list.length})` },
        );
        if (!ok) return false;
        let deleted = 0;
        for (const name of list) {
            if (kind === 'preset') {
                ctxApi.runtime().lists = await rpc('preset.delete', { name });
            } else if (kind === 'worldbook') {
                ctxApi.runtime().lists = await rpc('world.delete', { name });
            } else {
                const res = await dbCall('delete', { kind, name });
                if (res.needsReload) ctxApi.markNeedsReload();
                ctxApi.addReceipt(res, '批量删除 · ' + name);
            }
            const opened = ctxApi.findTab(kind, name);
            if (opened) await ctxApi.closeTab(opened.id, true);
            deleted++;
        }
        notify(`已批量删除 ${deleted} 项（均已自动备份）`);
        return true;
    }

    return {
        openNewTabDialog,
        openExistingTab,
        createNewDocumentTab,
        loadCurrentPromptTab,
        importDocumentTab,
        importIntoDraft,
        importCharacterFile,
        renameDocument,
        deleteDocument,
        batchDeleteLibrary,
        batchDeleteCharacters,
        changeCharacterAvatar,
        openCharacterWorldBindingsDialog,
        jumpToCharacterWorldbook,
        openCharacterTagsDialog,
        saveDraft,
        applyDatabaseDraft,
        activateInHost,
        openFeatureSwitchDialog,
        openDbRunConfig,
        globalFindReplace,
        openToolsDialog,
        compareAllDialog,
        exportDraft,
        editFoldersDialog,
        openBindingsDialog,
        openPresetParamsDialog,
        tokenStatsDialog,
        openReceiptsDialog,
        openDocMetaJsonDialog,
    };
}
