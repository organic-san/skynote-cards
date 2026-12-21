import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.ts';
import { cardExists, countCardFiles, envExists, readCard, readCardWithEnv } from '../store/files.ts';
import {
  CardIndex,
  TAG_SORTS,
  type CardRow,
  type CardRowWithTags,
  type TagSort,
} from '../store/index/index.ts';
import { lockedTags } from '../store/tags.ts';
import { GitBackup } from '../store/backup.ts';
import type { CorpusStore } from '../store/remote.ts';
import { isValidIdFormat } from '../domain/id.ts';
import { embedFor } from './embed.ts';
import { renderMarkdown, renderPage, safeHref, taskMarks, type PageOptions } from './render.ts';
import {
  EXPAND_TITLE,
  EXPAND_TYPES,
  FORM_SPEC_TABLE,
  actionsFor,
  carryLinks,
  envBase,
  envLabel,
  formTitle,
  headingOf,
  clip,
  ruminationView,
  flattenThread,
  formSpec,
  DEFAULT_REL,
  relLabel,
  relOptions,
  stampFull,
  stampShort,
  supersededMarks,
  supersededNotice,
  toItem,
  updateView,
} from './present.ts';
import {
  CARD_TYPES,
  PROVENANCES,
  TYPE_LABELS,
  allowedTargets,
  isCardType,
  isRel,
  type CardDraft,
  type CardType,
} from '../domain/types.ts';
import { cardText, fleetingDraft, fleetingText, formFields } from '../domain/card.ts';
import { LOCKED_MESSAGE } from '../domain/rules.ts';
import {
  contentRev,
  createCard,
  deleteCard,
  ruminationFor,
  toggleTask,
  updateCard,
  type CardServiceDeps,
} from '../service/cards.ts';
import { createEnv, envList, homeEnv, orderEnvs, renameEnv } from '../service/envs.ts';
import * as lists from '../service/lists.ts';
import { updateCorpus } from '../service/update.ts';

/** HTTP 這一層：解析請求、呼叫下面、選一份模板。業務判斷不放在這裡。 */

/** App Engine 開新機器時打的路徑（app.yaml 的 inbound_services: warmup）。不經過 IAP（見 app.ts）。 */
export const WARMUP_PATH = '/_ah/warmup';

/**
 * 引用串一次撈幾層。上游與下游預設展開的深度不同：
 * 上游要的是「馬上知道我在回應誰」，一層就夠；
 * 下游是主動探索，多開一層。
 */
const THREAD_DEPTH = 4;
const UPSTREAM_OPEN = 0;
const DOWNSTREAM_OPEN = 1;

// ---------------------------------------------------------------- 請求解析

function wantsJson(req: FastifyRequest): boolean {
  const accept = String(req.headers.accept ?? '');
  if (accept.includes('application/json')) return true;
  const ct = String(req.headers['content-type'] ?? '');
  return ct.includes('application/json') && !accept.includes('text/html');
}

function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (v === undefined || v === null || v === '') return [];
  return [String(v)];
}

/**
 * 送出表單時所在的那一頁（瀏覽器帶來的 Referer）。只認同一個站、讀得回來的頁面：
 * 首頁、標籤、搜尋、建立表單（可以在環境底下）、卡片頁與編輯頁；其他回 null。
 */
function pageBefore(req: FastifyRequest): string | null {
  const ref = req.headers.referer;
  if (typeof ref !== 'string') return null;
  let u: URL;
  try {
    u = new URL(ref);
  } catch {
    return null;
  }
  if (u.host !== req.headers.host) return null;
  const page =
    /^(?:\/e\/[^/]+)?\/(?:|tags|search|new)$/.test(u.pathname) || /^\/c\/[^/]+(?:\/edit)?$/.test(u.pathname);
  return page ? u.pathname + u.search : null;
}

/** 環境改名之後，原本那一頁的網址：在被改名的環境底下就換成新名字，其他不變。 */
function renamedPage(page: string, from: string, to: string): string {
  const m = /^\/e\/([^/]+)(.*)$/.exec(page);
  if (!m) return page;
  try {
    return decodeURIComponent(m[1] as string) === from ? `${envBase(to)}${m[2]}` : page;
  } catch {
    return page;
  }
}

/**
 * 一行字串切成標籤。**只用空白分隔。**
 *
 * 逗號被推翻了：兩種分隔符並存時，`世界觀, 構想` 與 `世界觀 構想` 長得不一樣
 * 卻是同一件事，掃過去分不出標籤的邊界。只留空白之後，欄位裡看到幾個空白
 * 就是幾個標籤。
 *
 * 代價是習慣性打的逗號會變成標籤的一部分，而卡片過了反芻期就改不動了——
 * 所以那不是靜默吞下去，是一條會報錯的規則（見 rules.ts 的 checkTagChars）。
 */
function splitTags(line: string): string[] {
  return line
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t !== '');
}

function normalizeDraft(body: unknown): CardDraft {
  const b = (body ?? {}) as Record<string, unknown>;

  // 碎片的表單只有一個大文字框。那段話存進 title，body 留空——
  // 欄位反轉只在 fleetingDraft 裡定義一次，這裡照著用。
  //
  // 只有那張表單會送 quick_body。直接照欄位送上來的（API、測試）走原路，
  // 否則「型別是 fleeting」會被當成「一定來自那張表單」，把 title 洗掉。
  const single =
    b.type === 'fleeting' && b.quick_body !== undefined
      ? fleetingDraft(String(b.quick_body))
      : null;

  let tags: string[];
  if (Array.isArray(b.tags)) tags = b.tags.map((t) => String(t));
  else tags = splitTags(String(b.tags ?? ''));

  let links: { rel: string; to: string }[];
  if (Array.isArray(b.links)) {
    links = b.links.map((l) => {
      const o = (l ?? {}) as Record<string, unknown>;
      return { rel: String(o.rel ?? ''), to: String(o.to ?? '') };
    });
  } else {
    const rels = asArray(b.link_rel);
    const tos = asArray(b.link_to);
    links = rels.map((rel, i) => ({ rel, to: (tos[i] ?? '').trim() })).filter((l) => l.to !== '');
  }

  return {
    type: String(b.type ?? ''),
    title: single ? single.title : String(b.title ?? ''),
    body: single ? single.body : String(b.body ?? ''),
    tags,
    url: b.url === undefined || b.url === null ? null : String(b.url),
    provenance: b.provenance === undefined || b.provenance === null ? null : String(b.provenance),
    source_author: b.source_author == null ? null : String(b.source_author),
    source_date: b.source_date == null ? null : String(b.source_date),
    links,
  };
}

/**
 * 建立完之後去哪裡。
 *
 * 一般是新卡片頁——你要確認寫出來的東西長什麼樣子。碎片沒有這個需要：
 * 它的標題就是它的全部內容，剛才那個輸入框裡已經看過一次了。
 *
 * `draft` 是要清掉的草稿槽，掛在 `?d=` 上由前端讀走（見 public/js/draft.js）。
 * 掛在**導向**上而不是在渲染表單時清，是因為只有導向代表「這張卡真的寫成了」：
 * 驗證失敗走的是重新渲染那條路，草稿因此自動留著，不需要另一條規則。
 *
 * `home` 是碎片要回到的那一頁：它所在環境的首頁。在標籤篩選底下記的那一則
 * 要回到**同一份篩選**：在一個標籤底下連著記三則是這個功能的典型用法，
 * 每記一則就把篩選丟掉，等於要使用者每次重新點一次那個標籤。
 */
function afterCreate(
  type: string,
  id: string,
  home: string,
  from?: string,
  draft?: string,
): string {
  const base = type === 'fleeting' ? home : `/c/${id}`;
  const parts: string[] = [];
  // 碎片回首頁，沒有「已從 X 建立」那一行可講，from 就不必帶。
  if (type !== 'fleeting' && from) parts.push(`from=${from}`);
  if (draft) parts.push(`d=${encodeURIComponent(draft)}`);
  if (parts.length === 0) return base;
  return `${base}${base.includes('?') ? '&' : '?'}${parts.join('&')}`;
}

/**
 * 草稿槽帶上環境（v3.1），否則兩個環境的隨手記會共用同一格。
 * 沒有環境維持原來的名字，既有的草稿照樣找得到。`|` 不會出現在環境名稱裡，
 * 所以前綴的邊界不會跟槽名的其他部分混淆。
 */
function envScope(scope: string, env: string): string {
  return env === '' ? scope : `${env}|${scope}`;
}

/**
 * 草稿槽的名字。
 *
 * 前端不自己推導——型別、來源卡、當前的標籤篩選都只有伺服器知道，
 * 前端要猜就得把那些規則抄一份。所以槽名由這裡算好，印在表單上。
 * 以卡片 ID 為鍵的槽不帶環境：那張卡在哪裡，槽就跟著它。
 */
function newDraftScope(
  type: string,
  rel: string | null,
  srcId: string | undefined,
  env: string,
): string {
  if (srcId && type !== '' && rel) return `new:${type}:${rel}:${srcId}`;
  return envScope(type === '' ? 'new' : `new:${type}`, env);
}

/** 槽名會原樣回到網址與 HTML 屬性裡，所以擋掉控制字元、限長。 */
function safeScope(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
}

/** 原本的查詢字串（含 `?`），沒有就是空字串。導向時原樣帶過去。 */
function queryOf(req: FastifyRequest): string {
  const at = req.url.indexOf('?');
  return at === -1 ? '' : req.url.slice(at);
}

// ---------------------------------------------------------------- 路由

export function registerRoutes(
  app: FastifyInstance,
  index: CardIndex,
  git: GitBackup,
  config: Config,
  store: CorpusStore,
): void {
  const cards: CardServiceDeps = {
    corpusPath: config.corpusPath,
    index,
    git,
    store,
    logger: { error: (msg) => app.log.error(msg) },
    editWindowMs: config.editWindowMs,
  };

  const html = (reply: FastifyReply, body: string, code = 200) =>
    reply.code(code).type('text/html; charset=utf-8').send(body);

  /** 請求裡帶來的環境名稱，存在才算數；沒有環境是空字串。不存在回 null。 */
  const knownEnv = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    return envExists(config.corpusPath, raw) ? raw : null;
  };

  /**
   * 每一頁的側欄都帶著環境清單，下半再依頁面列最近的標籤或卡片，所以統一從這裡出去。
   * `env` 是這一頁所在的環境：側欄的每一項、隨手記、標籤連結都以它為準。
   * 模板拼網址用的 `base` 也從這裡塞進頁面資料，每一支路由不必各給一次。
   */
  const shell = (
    view: string,
    data: Record<string, unknown>,
    opts: PageOptions & { env: string },
  ) => {
    const env = opts.env;
    const base = envBase(env);
    // v3 §5：在一覽裡找方向的時候，主題（標籤）是入口；讀卡、寫卡的時候，
    // 要連到哪一張才是問題——看一眼名字就知道，不必每次都打字搜尋。
    const sideCards = opts.side === 'cards';
    // 隨手記出現在 fab 開著、又不是卡片頁動作選單的地方（見 layout.eta）。
    const quick = opts.fab !== false && !opts.fab?.actions;
    // 側欄的標籤跟表單的推薦是同一份：最近使用排前面、不列鎖定的，以這個環境為界。
    const suggestions =
      !sideCards || quick ? lists.tagSuggestions(index, lockedTags(config.corpusPath), env) : [];
    return renderPage(view, { ...data, base, env }, {
      ...opts,
      base,
      // v3.1：側欄的環境清單取代了原本的四份工作清單，依最近一張卡排。
      envs: envList(cards).map((e) => ({
        name: e.name,
        label: envLabel(e.name),
        href: `${envBase(e.name)}/`,
        on: e.name === env,
      })),
      // ?tag= 篩選生效時，隨手記記的就是那一堆底下的東西。槽名也跟著分開：
      // 切換標籤等於換一張表單，兩份草稿不該互相覆蓋。
      quickScope: envScope(opts.tag ? `quick:tag:${opts.tag}` : 'quick', env),
      quicktags: quick ? suggestions : undefined,
      sidetags: sideCards ? undefined : suggestions.map((t) => t.tag),
      recent: sideCards
        ? lists.recent(index, env).map((r) => ({ id: r.id, title: r.title, type: r.type }))
        : undefined,
    });
  };

  /** 找不到的頁面。網址在某個環境底下就留在那個環境，否則是首頁通往的那一個。 */
  const notFound = (req: FastifyRequest, reply: FastifyReply, message = '沒有這個位置。') => {
    if (wantsJson(req)) return reply.code(404).send({ ok: false, errors: ['找不到'] });
    const m = /^\/e\/([^/?#]+)/.exec(req.url);
    let env: string | null = null;
    if (m) {
      try {
        env = knownEnv(decodeURIComponent(m[1] as string));
      } catch {
        env = null;
      }
    }
    return html(
      reply,
      shell('message', { message }, { title: '404', env: env ?? homeEnv(cards) }),
      404,
    );
  };

  /**
   * 以環境為界的頁面（v3.1）。沒有環境用既有的網址，環境加上 `/e/{環境}` 前綴，
   * 其下是同一組路由——兩份註冊、同一個處理函式，環境由網址決定。
   *
   * 沒有環境是過渡的狀態：裡面的卡都搬進環境之後，它的頁面（GET）導向首頁通往的環境，
   * 舊的書籤因此照樣能用，隨手記也不會在一個看不見的地方寫下新卡。
   */
  const scoped = (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: FastifyRequest, reply: FastifyReply, env: string) => Promise<unknown>,
  ) => {
    app.route({
      method,
      url: path,
      handler: async (req, reply) => {
        if (method === 'GET') {
          const home = homeEnv(cards);
          if (home !== '') return reply.redirect(`${envBase(home)}${path}${queryOf(req)}`);
        }
        return handler(req, reply, '');
      },
    });
    app.route({
      method,
      url: `/e/:env${path}`,
      handler: async (req, reply) => {
        const env = knownEnv((req.params as { env: string }).env);
        if (env === null || env === '') return notFound(req, reply, '沒有這個環境。');
        return handler(req, reply, env);
      },
    });
  };

  // 環境的首頁一律帶結尾的斜線，`/e/繪圖` 導過去。
  app.get('/e/:env', async (req, reply) => {
    const env = knownEnv((req.params as { env: string }).env);
    if (env === null || env === '') return notFound(req, reply, '沒有這個環境。');
    return reply.redirect(`${envBase(env)}/${queryOf(req)}`);
  });

  // ---- 時間逆序的卡片流

  scoped('GET', '/', async (req, reply, env) => {
    const q = req.query as Record<string, string | undefined>;
    // 「已隱藏」跟型別是同一排互斥的篩選（v3.2 §2.3），所以兩個都帶時只認它。
    const hidden = q.hidden === '1';
    const type = !hidden && CARD_TYPES.includes(q.type as CardType) ? q.type : undefined;
    const tag = q.tag && q.tag !== '' ? q.tag : undefined;
    const page = Math.max(1, Number(q.page ?? 1) || 1);

    const { rows, total, pages, hidden: hiddenCount } = lists.feed(index, { env, type, tag, hidden, page });

    const base = envBase(env);
    const parts: string[] = [];
    if (hidden) parts.push('hidden=1');
    if (type) parts.push(`type=${encodeURIComponent(type)}`);
    if (tag) parts.push(`tag=${encodeURIComponent(tag)}`);
    const baseQuery = `${base}/?${parts.length ? `${parts.join('&')}&` : ''}`;

    return html(
      reply,
      shell(
        'feed',
        {
          items: lists.decorate(index, rows).map((r) => toItem(r, env)),
          total,
          type,
          tag,
          hidden,
          hiddenCount,
          types: CARD_TYPES.map((t) => ({ value: t, label: TYPE_LABELS[t] })),
          tagQuery: tag ? `&tag=${encodeURIComponent(tag)}` : '',
          baseQuery,
          page,
          pages,
        },
        // tag 一路帶到 layout：右下的隨手記要說出「現在記的是哪一堆」，
        // 並在送出時自動帶上那個標籤（見 layout.eta 與 POST /quick）。
        { title: tag ? `#${tag}` : env === '' ? 'cards' : env, nav: 'feed', tag, env },
      ),
    );
  });

  // ---- 建立

  const newFormPage = (
    env: string,
    values: Record<string, string>,
    links: {
      rel: string;
      to: string;
      title?: string | null;
      /** 目標的型別。收窄 rel 選項要用，不顯示。 */
      targetType?: string | null;
      fixed?: boolean;
    }[],
    opts: {
      replyTo?: string;
      errors?: string[];
      source?: CardRowWithTags | null;
      /** 這張表單的草稿槽。 */
      draftScope?: string;
      /** 順便清掉的另一格（隨手記按「展開」時，那一格已經沒有用了）。 */
      draftClear?: string;
      /**
       * 隨手記「展開」來的（v3 §4.3）：型別在思考與產出之間選，不鎖。
       * 表單帶著 entry=expand 送出，驗證失敗退回時這個選擇照樣留著——
       * 思考因為沒有標籤被擋下來時，改成產出正是一條合理的出路。
       */
      expand?: boolean;
    } = {},
  ) => {
    const merged = {
      type: '',
      rel: '',
      title: '',
      body: '',
      tags: '',
      url: '',
      provenance: '',
      source_author: '',
      source_date: '',
      env,
      ...values,
    };

    /*
      伺服器有沒有替使用者填東西進來。

      有的話草稿就不靜默還原——那份預填是使用者「剛才按了那顆按鈕」的結果
      （繼承的標籤、完整化的碎片內文、母卡帶來的網址與作者），
      靜默覆蓋等於把那個動作吃掉。改成在表單上方問一次（見 draft.js）。

      型別與 rel 不算預填：它們是入口的身分，不是使用者寫的字。
    */
    const prefilled =
      links.length > 0 ||
      (['title', 'body', 'tags', 'url', 'source_author', 'source_date'] as const).some(
        (k) => (merged[k] ?? '') !== '',
      );

    /*
      新卡落在哪個環境（v3.1）。隨手記、追加外部資料、裸的 /new 都是目前所在的環境，
      表單上不問；從卡片頁 + 進來的預設是來源卡的環境，可以改選——
      跨環境衍生是明確的需求（專題最早的發想，來自故事與創意發想）。
      只有一個環境可選時不必問。
    */
    const envChoices = opts.source ? envList(cards) : [];

    return shell(
      'new',
      {
        values: merged,
        links,
        draftScope: opts.draftScope ?? envScope('new', env),
        draftClear: opts.draftClear ?? '',
        draftPrefilled: prefilled,
        errors: opts.errors ?? [],
        replyTo: opts.replyTo ?? '',
        source: opts.source
          ? {
              id: opts.source.id,
              type: opts.source.type,
              typeLabel: TYPE_LABELS[opts.source.type as CardType] ?? opts.source.type,
              heading: headingOf(opts.source),
              title: opts.source.title,
              tags: opts.source.tags,
              date: stampShort(opts.source.created),
              body_html: renderMarkdown(cardText(opts.source)),
              provenance: opts.source.provenance === 'default' ? null : opts.source.provenance,
            }
          : null,
        envs:
          envChoices.length > 1
            ? envChoices.map((e) => ({ name: e.name, label: envLabel(e.name) }))
            : [],
        // U14：說出這是什麼動作，而且在送出**前**就看得到。
        action: opts.expand
          ? EXPAND_TITLE
          : formTitle(values.type ?? '', values.rel ?? '', opts.source ?? null),
        expand: opts.expand ?? false,
        types: (opts.expand ? EXPAND_TYPES : CARD_TYPES).map((t) => ({
          value: t,
          label: TYPE_LABELS[t],
        })),
        // 型別由入口決定時就鎖住：那些入口同時預填了型別與那條連結，
        // 改了型別，預填的關係多半就不再合法，表單會變成一張送不出去的表，
        // 而畫面上看不出為什麼。要選的只有裸的 /new 與隨手記的展開。
        locked: !opts.expand && (values.type ?? '') !== '',
        typeLabel: TYPE_LABELS[(values.type ?? '') as CardType] ?? '',
        // 每一列各自依自己的目標收窄；沒有目標的用整組。
        rels: relOptions(values.type ?? ''),
        rowRels: links.map((l) => relOptions(values.type ?? '', l.targetType ?? null)),
        spec: formSpec(values.type ?? ''),
        specs: FORM_SPEC_TABLE,
        relTable: Object.fromEntries(CARD_TYPES.map((t) => [t, relOptions(t)])),
        default_rels: DEFAULT_REL,
        // 「帶入原卡的連結」那顆按鈕要加的列（v3.2 §5）。驗證失敗退回時也要在：
        // 來源跟著回來了，按鈕就該跟著回來。已經在表單上的那幾條由 links.js 扣掉。
        carry: opts.source ? carryLinks(values.type ?? '', index.outLinks(opts.source.id)) : [],
        provenances: PROVENANCES,
        // 標籤推薦：直接嵌在頁面裡，不開端點——標籤表很小，沒有網路往返的必要。
        // 推薦的是新卡要落進的那個環境用過的標籤。
        tags_all: lists.tagSuggestions(index, lockedTags(config.corpusPath), merged.env),
      },
      // 寫卡的時候側欄列最近的卡片：連結要指向誰，看一眼名字就知道（v3 §5）。
      { title: '新增', fab: false, side: 'cards', env },
    );
  };

  scoped('GET', '/new', async (req, reply, env) => {
    const q = req.query as Record<string, string | undefined>;
    const target = q.to && isValidIdFormat(q.to) ? index.getCard(q.to) : null;
    const type = isCardType(q.type) ? q.type : '';

    // 入口把型別與 rel 都填好了，所以這裡只驗一次「這個組合合法嗎」——
    // 而且要連目標的型別一起驗：`thinking` 能用 `refutes`，但不能指向
    // 一份 original。不合法就退回沒有預填連結的空表單，
    // 而不是給一張送得出去的樣子、卻一定被規則擋下來的表。
    const rel =
      target &&
      isRel(q.rel) &&
      isCardType(type) &&
      isCardType(target.type) &&
      (allowedTargets(type, q.rel)?.includes(target.type) ?? false)
        ? q.rel
        : null;
    const links =
      target && rel
        ? [{ rel, to: target.id, title: target.title, targetType: target.type, fixed: true }]
        : [];

    /*
      更新（v3.3 §2）：新版本從舊版本改起，標題、內文、網址照原卡帶入。
      連結不帶——新版本可能正是要換掉依據；要的話按「帶入原卡的連結」（v3.2 §5）。
      完整化也走 updates，但碎片沒有標題，那段話帶進內文（A.5 的欄位反轉在這裡收尾）。
      沒有標題的資料同理：標題欄空著，那段文字帶進內文（formFields，v3.3 §6）。
      矩陣裡 updates 只有完整化是跨型別的，其餘新舊兩張必定同型。
    */
    const updating = target && rel === 'updates' ? target : null;
    const revision: Record<string, string> =
      updating === null
        ? {}
        : updating.type === 'fleeting'
          ? { body: fleetingText(updating) }
          : { ...formFields(updating), url: updating.url ?? '' };

    // 基於既有卡片建立時（在卡片頁按下 +），自動帶入原卡片的標籤。
    const tags = target ? target.tags.join(' ') : '';

    // 節錄與更新外部資料：帶入母卡的網址、作者、原始年份、來源標記（標籤由上方統一帶入）。
    const values: Record<string, string> = {
      type,
      rel: rel ?? '',
      tags,
      // 從卡片頁 + 進來的，新卡預設落在來源卡的環境（v3.1）。
      env: target ? target.env : env,
      ...revision,
      ...(target && (rel === 'part-of' || rel === 'updates') && target.type === 'original'
        ? {
            url: target.url ?? '',
            source_author: target.source_author ?? '',
            source_date: target.source_date ?? '',
            provenance: target.provenance ?? '',
          }
        : {}),
    };

    return html(
      reply,
      newFormPage(env, values, links, {
        replyTo: target?.id,
        source: target,
        draftScope: newDraftScope(type, rel, target?.id, env),
      }),
    );
  });

  scoped('POST', '/new', async (req, reply, env) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const draft = normalizeDraft(b);
    // 新卡落進的環境：表單上選的（從卡片頁 + 進來時可以改選），沒帶就是網址的那一個。
    const target = typeof b.env === 'string' ? b.env : env;
    // 表單裡帶著它是從哪張卡開出來的，驗證失敗退回時來源面板才能跟著回來。
    const replyTo = String(b.reply_to ?? '');
    /*
      草稿槽同理：退回的那張表單必須是同一格，否則使用者改完再送一次，
      存的是新的一格，舊的那格永遠留著。

      沒帶槽名的請求（API、測試）維持原樣：**導向不掛 ?d=**。
      憑空給一個預設值等於叫一個從來沒存過草稿的客戶端去清一格不存在的東西，
      而且會把一個查詢參數黏在每一條導向上。表單重繪那條路才需要保底值。
    */
    const draftScope = safeScope(b.draft_scope);
    const source = isValidIdFormat(replyTo) ? index.getCard(replyTo) : null;
    // 隨手記展開來的表單退回時，型別照樣是二選一（見 newFormPage 的 expand）。
    const expand = b.entry === 'expand';

    // 503 是遠端存不進去：內容沒問題，稍後原樣再送就好。表單照樣重繪，草稿不清。
    const reject = (errors: string[], code = 400) => {
      if (wantsJson(req)) return reply.code(code).send({ ok: false, errors });
      return html(
        reply,
        newFormPage(
          env,
          {
            type: draft.type,
            title: draft.title,
            body: draft.body,
            tags: draft.tags.join(' '),
            url: draft.url ?? '',
            provenance: draft.provenance ?? '',
            source_author: draft.source_author ?? '',
            source_date: draft.source_date ?? '',
            env: target,
          },
          draft.links.map((l) => {
            const t = index.getCard(l.to);
            return { ...l, title: t?.title ?? null, targetType: t?.type ?? null };
          }),
          {
            errors,
            source,
            replyTo: source?.id,
            draftScope: draftScope || envScope('new', env),
            expand,
          },
        ),
        code,
      );
    };

    const result = await createCard(cards, draft, target);
    if (!result.ok) return reject(result.errors, result.unavailable ? 503 : 400);

    const { id } = result.card;
    // 送出後導向新卡片頁，頂端顯示一行「已從 ⟨來源卡標題⟩ 建立」，
    // 讓來源可一鍵返回——建立一張卡幾乎總是為了回到剛才在看的東西。
    //
    // 碎片例外：它的標題就是它的全部內容，跳過去只是把同一句話再讀一次。
    // 回它所在環境的首頁反而讓「連著記三句」變順。
    const location = afterCreate(result.card.type, id, `${envBase(target)}/`, source?.id, draftScope);
    if (wantsJson(req)) {
      return reply.code(302).header('location', location).send({ ok: true, id });
    }
    return reply.code(302).header('location', location).send();
  });

  /**
   * 右下浮動按鈕：隨手記。
   *
   * 一個文字框、一個標籤欄加一個送出鍵，**只寫碎片**（v3 §4.3）。沒有型別選單、
   * 沒有連結。要記成思考或產出就按「展開」進完整表單。R11 只管思考，
   * 所以這裡的標籤欄是選填，空著照樣記得成。寫進目前所在的環境（v3.1）：網址決定。
   *
   * 這條路徑刻意跟 /new 分開：把外面的東西收進來，和把腦袋裡的東西倒出來，
   * 是截然不同的兩種動機，共用一顆按鈕會讓兩邊都變鈍。
   */
  scoped('POST', '/quick', async (req, reply, env) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    /*
      標籤欄（v3.3 §12）。首頁 `?tag=` 篩選生效時，那個標籤預先填在欄裡（見 layout.eta）：
      在一堆同標籤的卡片裡看到什麼想記下來，那一則幾乎必然屬於同一堆。
      填進去的**不鎖定**，可以刪——篩選只是你此刻在看哪一堆，不是對這張新卡的承諾。
    */
    const tags = splitTags(String(b.tags ?? ''));
    /*
      記完回哪裡，看的是送出時在看哪一份篩選（from_tag），不是標籤欄。
      標籤欄能自己打字之後，在首頁隨手標一個 #讀書，不代表要被帶去 ?tag=讀書。
    */
    const fromTag = splitTags(String(b.from_tag ?? ''))[0];
    const draftScope = safeScope(b.draft_scope);

    /*
      隨手記展開為完整表單，打到一半的字帶進內文。型別在思考與產出之間選，
      預設思考（EXPAND_TYPES）。走 POST 傳遞已輸入內容，避免草稿出現在網址或日誌中。

      草稿槽沿用 new:thinking:expand 這個名字：它認的是「展開」這個入口，
      不是型別——改名只會讓既有的草稿找不到。
    */
    if (b.expand !== undefined) {
      return html(
        reply,
        newFormPage(
          env,
          { type: 'thinking', body: String(b.body ?? ''), tags: tags.join(' ') },
          [],
          {
            draftScope: envScope('new:thinking:expand', env),
            draftClear: draftScope,
            expand: true,
          },
        ),
      );
    }

    const result = await createCard(
      cards,
      {
        type: 'fleeting',
        ...fleetingDraft(String(b.body ?? '')),
        tags,
        url: null,
        provenance: null,
        source_author: null,
        source_date: null,
        links: [],
      },
      env,
    );

    if (!result.ok) {
      const code = result.unavailable ? 503 : 400;
      if (wantsJson(req)) return reply.code(code).send({ ok: false, errors: result.errors });
      return html(
        reply,
        shell('message', { message: result.errors.join('；') }, { title: '沒寫成', env }),
        code,
      );
    }
    const { id } = result.card;
    // 剛才在看某個標籤，記完就回到那裡：連著記好幾則是典型用法。
    const base = envBase(env);
    const home = fromTag === undefined ? `${base}/` : `${base}/?tag=${encodeURIComponent(fromTag)}`;
    const location = afterCreate(result.card.type, id, home, undefined, draftScope);
    if (wantsJson(req)) {
      return reply.code(302).header('location', location).send({ ok: true, id });
    }
    return reply.code(302).header('location', location).send();
  });

  // ---- 檢視

  app.get('/c/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isValidIdFormat(id)) return notFound(req, reply);
    const card = index.getCard(id);
    if (!card) return notFound(req, reply);

    const out = index.outLinks(id);
    const back = index.backLinks(id);
    const fromId = (req.query as Record<string, string | undefined>).from;
    const raw = fromId && isValidIdFormat(fromId) ? index.getCard(fromId) : null;
    // 「已從 X 建立」是一句話，所以 X 在這裡截（見 present.ts 的 clip）。
    const from = raw ? { id: raw.id, title: clip(raw.title, 24) } : null;

    // D.5 與「還能不能編輯」是同一個狀態，所以只問一次。
    const rumination = ruminationFor(cards, card);

    /*
      複製鈕要交出去的原文。結尾空白剪掉，理由有兩層：

      剪貼簿裡多一個換行是噪音，這是它自己的理由。另一個是索引裡的 body
      在重建前後不是同一個字串——建立時寫進索引的是**序列化前**的值，
      而重建讀的是檔案（serializeCard 會補一個結尾換行）。渲染成 HTML 時
      看不出來，但原文照印就會漏出去。這裡只治呈現，底層那個不一致
      在 domain/service 層，不屬於本版範圍。
    */
    const body_md = cardText(card).replace(/\s+$/, '');

    // 卡片的網址是全域的（不帶環境）；頁面的外殼以這張卡所屬的環境為目前環境。
    const env = card.env;
    const upstream = flattenThread(index.linkTree(id, 'out', THREAD_DEPTH), UPSTREAM_OPEN, 'out', env);
    const downstream = flattenThread(index.linkTree(id, 'in', THREAD_DEPTH), DOWNSTREAM_OPEN, 'in', env);
    const has_toggles = upstream.some((r) => r.children > 0) || downstream.some((r) => r.children > 0);

    return html(
      reply,
      shell(
        'card',
        {
          card,
          // 碎片沒有標題（headingOf 回 null），那段話改走內文的位置——
          // 它本來就是內容，印成 h1 會得到一面粗體的牆。
          heading: headingOf(card),
          created_display: stampFull(card.created),
          created_short: stampShort(card.created),
          revised_display: card.revised ? stampFull(card.revised) : null,
          provenance: card.provenance === 'default' ? null : card.provenance,
          rumination: ruminationView(rumination),
          url_href: safeHref(card.url),
          embed: embedFor(card.url),
          body_html: renderMarkdown(body_md),
          /*
            複製鈕要交出去的**原始 Markdown**（不含 frontmatter、標題與關聯）。

            從渲染好的 HTML 反解析回 Markdown 是做不準的——它已經丟掉了
            原本的記號選擇（`*` 還是 `_`、有沒有硬換行）。所以原文直接印在
            data-md 上，代價是內文在頁面裡出現兩次。以卡片的實際量級
            （幾 KB）換一個「複製出來跟你當初打的一模一樣」，划得來。

            碎片走 cardText：它那段話存在 title 裡（A.5 的欄位反轉）。
          */
          body_md,
          // 勾選（R14）帶回來比對用：頁面載入之後別處改過，序號可能已經指到別的項目。
          // 索引與檔案算得出同一個值（見 service 的 contentRev）。
          rev: contentRev(card),
          upstream,
          downstream,
          has_toggles,
          upstream_count: out.length,
          downstream_count: back.length,
          // 已被更新或反駁時，頂端那一塊淺紅色的提示（v3.2 §2.5）。
          superseded: supersededNotice(card.type, back, env),
          type_label: TYPE_LABELS[card.type as CardType] ?? card.type,
          from: from ? { id: from.id, title: from.title } : null,
          editable: rumination.open,
        },
        {
          title: card.title,
          fab: { actions: actionsFor(card.type, id, env) },
          side: 'cards',
          activeId: id,
          env,
        },
      ),
    );
  });

  /**
   * R14：切換一個勾選標記。不算修改，所以不問反芻期也不問定案。
   *
   * 第 k 個標記在原文裡的哪裡，由這裡用解析器算（render.ts 的 taskMarks）——
   * 跟畫出核取方塊的是同一份解析，序號因此對得上。service 不能碰 render，
   * 所以交下去的是位置。原文讀檔案而不是索引：寫回去的是檔案。
   */
  app.post('/c/:id/tasks/:k', async (req, reply) => {
    const { id, k } = req.params as { id: string; k: string };
    if (!isValidIdFormat(id) || !cardExists(config.corpusPath, id)) return notFound(req, reply);

    const b = (req.body ?? {}) as Record<string, unknown>;
    const n = Number(k);
    if (!Number.isInteger(n) || n < 0 || typeof b.checked !== 'boolean' || typeof b.rev !== 'string') {
      return reply.code(400).send({ ok: false, errors: ['請求格式不對'] });
    }

    const at = taskMarks(cardText(readCard(config.corpusPath, id)))[n] ?? -1;
    const result = await toggleTask(cards, id, { at, checked: b.checked, rev: b.rev });
    if (!result.ok) {
      return reply.code({ conflict: 409, unavailable: 503, invalid: 400 }[result.reason]).send({
        ok: false,
        errors: result.errors,
      });
    }
    // 新的原文一起交回去：複製與下載讀的是頁面上那一份，不更新就會交出勾選前的版本。
    return reply.send({ ok: true, rev: result.rev, md: cardText(result.card).replace(/\s+$/, '') });
  });

  // ---- 反芻期內的修改（產出沒有反芻期，被引用之前都可以，R15）

  app.get('/c/:id/edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isValidIdFormat(id) || !cardExists(config.corpusPath, id)) return notFound(req, reply);
    const { card, env } = readCardWithEnv(config.corpusPath, id);
    const out = index.outLinks(id);
    const rumination = ruminationFor(cards, card);
    if (!rumination.open) {
      return html(
        reply,
        shell('message', { message: LOCKED_MESSAGE, back_id: id }, { title: 'locked', env }),
        403,
      );
    }
    return html(
      reply,
      shell(
        'edit',
        {
          card,
          type_label: TYPE_LABELS[card.type as CardType] ?? card.type,
          created_display: stampFull(card.created),
          // 沒有期限（R15）就沒有倒數，改成一行說明。
          lock_at: rumination.until ?? '',
          no_window: rumination.until === null,
          // 送出時帶回來：兩台裝置都開著這一頁時，舊的那頁一存就會蓋掉另一頁的修改。
          rev: contentRev(card),
          // 編輯頁一律是伺服器預填的，所以草稿不靜默覆蓋（見 draft.js）。
          draftScope: `edit:${card.id}`,
          tags_line: card.tags.join(' '),
          tags_all: lists.tagSuggestions(index, lockedTags(config.corpusPath), env),
          // R7：既有的連結是一份唯讀清單，新增的才是表單列。兩者分開呈現，
          // 因為它們能做的事不一樣——分不開的話「只增不減」就要靠說明去講。
          links: out.map((l) => ({
            rel: l.rel,
            label: relLabel(l.rel, 'out'),
            to: l.id,
            title: l.title,
          })),
          // R8：碎片不得有連結，所以整個區塊不出現（跟建立表單同一張表）。
          can_link: formSpec(card.type).links,
          // 碎片只給一個大文字框，那段話從 fleetingText 拿（A.5 的欄位反轉）。
          single: formSpec(card.type).single,
          single_text: fleetingText(card),
          // 其他型別的標題與內文照表單上的樣子印：沒有標題的資料，那段文字回到內文欄（v3.3 §6）。
          fields: formFields(card),
          optional_title: formSpec(card.type).optionalTitle,
          // links.js 讀的是一張「型別 → 可用關係」的表。這一頁型別是固定的，
          // 所以表裡只有一格。
          rel_table: { [card.type]: relOptions(card.type) },
          default_rels: DEFAULT_REL,
        },
        { title: 'edit', fab: false, side: 'cards', activeId: card.id, env },
      ),
    );
  });

  app.put('/c/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isValidIdFormat(id) || !cardExists(config.corpusPath, id)) return notFound(req, reply);

    const b = (req.body ?? {}) as Record<string, unknown>;
    // 碎片的編輯表單只送 quick_body，跟建立時同一條守門（見 normalizeDraft）：
    // 只有那張表單會送它，別的型別帶了也不認，否則 title 會被整段洗掉。
    const single =
      b.quick_body !== undefined && index.typeOf(id) === 'fleeting'
        ? fleetingDraft(String(b.quick_body))
        : null;
    const result = await updateCard(cards, id, {
      title: single ? single.title : b.title == null ? undefined : String(b.title),
      tags:
        b.tags === undefined
          ? undefined
          : Array.isArray(b.tags)
            ? b.tags.map((t) => String(t))
            : splitTags(String(b.tags)),
      url: b.url === undefined ? undefined : String(b.url ?? ''),
      body: single ? single.body : b.body === undefined ? undefined : String(b.body),
      // R7：只有「要新增的」，沒有「完整的 links」——刪除在這條路徑上
      // 沒有表示法，見 service 的 UpdatePatch。
      addLinks: Array.isArray(b.add_links)
        ? (b.add_links as { rel?: string; to?: string }[])
        : undefined,
      rev: typeof b.rev === 'string' ? b.rev : undefined,
    });

    if (!result.ok) {
      const code = { locked: 403, conflict: 409, invalid: 400, unavailable: 503 }[result.reason];
      return reply.code(code).send({ ok: false, errors: result.errors });
    }
    return reply.send({ ok: true, id, revised: result.card.revised });
  });

  /**
   * R9：反芻期內、尚未被指向的卡片可以刪除。
   *
   * v1 的「沒有任何 endpoint 能刪除卡片」被推翻（spec G 節：I2 被 D 節修訂）。
   * 理由是 R7——連結只增不減，誤加就收不回；若連整張卡都不能刪，
   * 一次手滑就永久留在語料庫裡。R6 保證被指向的卡片刪不掉，
   * 所以這條路徑永遠不會製造壞連結。
   */
  app.delete('/c/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isValidIdFormat(id) || !cardExists(config.corpusPath, id)) return notFound(req, reply);

    const result = await deleteCard(cards, id);
    if (!result.ok) {
      return reply.code(result.unavailable ? 503 : 403).send({ ok: false, errors: result.errors });
    }
    return reply.send({ ok: true, id });
  });

  // ---- 標籤、搜尋

  scoped('GET', '/tags', async (req, reply, env) => {
    const raw = (req.query as Record<string, string | undefined>).sort;
    // v3 §6.2：預設是最近使用——這一頁最常拿來看「最近在想什麼」。
    const sort = (TAG_SORTS as readonly string[]).includes(raw ?? '')
      ? (raw as TagSort)
      : 'recent';
    return html(
      reply,
      shell(
        'tags',
        {
          tags: lists.tagCounts(index, { env, sort, locked: lockedTags(config.corpusPath) }),
          sort,
          // 三種排法對應三個問題，順序由「最常問的排前面」決定，不按字母。
          // 第一個就是預設，所以它的連結不帶 ?sort=（見 tags.eta）。
          sorts: [
            { value: 'recent', label: '最近' },
            { value: 'count', label: '數量' },
            { value: 'name', label: '名稱' },
          ],
        },
        { title: 'tags', nav: 'tags', env },
      ),
    );
  });

  scoped('GET', '/search', async (req, reply, env) => {
    const qs = req.query as Record<string, string | undefined>;
    const q = String(qs.q ?? '').trim();
    // 型別篩選複用首頁那組 chip 的視覺語彙——問的是同一件事：
    // 換一個角度看同一堆東西。複雜語法（AND/OR、日期範圍）不在這一版。
    const type = CARD_TYPES.includes(qs.type as CardType) ? qs.type : undefined;
    // v3.1：預設只搜這個環境，可以切到所有環境。只有一個環境時不必切。
    const scopes = envList(cards).length > 1;
    const all = scopes && qs.all === '1';
    const items = lists
      .decorate(index, lists.search(index, q, { type, env: all ? undefined : env }))
      .map((r) => toItem(r, env));
    const base = envBase(env);
    const typeQuery = type ? `&type=${encodeURIComponent(type)}` : '';
    return html(
      reply,
      shell(
        'search',
        {
          q,
          items,
          searched: q !== '',
          type,
          types: CARD_TYPES.map((t) => ({ value: t, label: TYPE_LABELS[t] })),
          baseQuery: `${base}/search?q=${encodeURIComponent(q)}${all ? '&all=1' : ''}`,
          // 範圍切換：這個環境或所有環境，型別篩選照樣留著。
          scopes,
          all,
          envName: envLabel(env),
          scopeQuery: `${base}/search?q=${encodeURIComponent(q)}${typeQuery}`,
        },
        { title: '搜尋', q, nav: 'search', env },
      ),
    );
  });

  /**
   * 建立表單的連結選擇器。連結可以跨環境，所以搜所有環境；
   * `env` 是表單所在的環境，那裡的卡排在前面，其他環境的標出環境名（v3.1）。
   */
  app.get('/api/search', async (req, reply) => {
    const qs = req.query as Record<string, unknown>;
    const q = String(qs.q ?? '');
    const env = typeof qs.env === 'string' ? qs.env : '';
    const limit = Math.min(50, Math.max(1, Number(qs.limit ?? 10) || 10));
    const rows: CardRow[] = lists.picker(index, q, limit, env);
    return reply.send(
      rows.map((r) => ({
        id: r.id,
        title: r.title,
        type: r.type,
        created: r.created,
        env: r.env,
        envLabel: envLabel(r.env),
        // 已被取代的卡照樣列，標出來（v3.3 §11.2）：新舊兩張常常同名。
        marks: supersededMarks(r.type, index.supersedingRels(r.id)),
      })),
    );
  });

  // ---- 環境（v3.1）

  /** 環境的建立與改名沒成功時：說原因，附一條回去的路。 */
  const envFailed = (
    req: FastifyRequest,
    reply: FastifyReply,
    env: string,
    result: { errors: string[]; unavailable?: true },
  ) => {
    const code = result.unavailable ? 503 : 400;
    if (wantsJson(req)) return reply.code(code).send({ ok: false, errors: result.errors });
    return html(
      reply,
      shell(
        'message',
        {
          message: result.errors.join('；'),
          back_href: `${envBase(env)}/`,
          back_label: `回到${envLabel(env)}`,
        },
        { title: '沒改成', env },
      ),
      code,
    );
  };

  /** 環境面板的新增。建好就進那個環境。 */
  app.post('/envs', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const from = knownEnv(b.from) ?? homeEnv(cards);
    const result = await createEnv(cards, String(b.name ?? ''));
    if (!result.ok) return envFailed(req, reply, from, result);
    const location = `${envBase(result.name)}/`;
    if (wantsJson(req)) return reply.code(302).header('location', location).send({ ok: true, name: result.name });
    return reply.code(302).header('location', location).send();
  });

  /**
   * 環境面板的改名。卡片的 ID 與網址不變，環境的網址換成新名字。
   *
   * 改完回到按下去時所在的那一頁：面板裡每個環境都能改，改的多半不是正在看的那一個。
   * 那一頁在被改名的環境底下，就換成新名字的網址；認不出那一頁，就進到改好的那個環境。
   * 沒改成的說明頁留在按下去時所在的環境（表單的 at）。
   */
  app.post('/envs/rename', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const from = String(b.from ?? '');
    const result = await renameEnv(cards, from, String(b.name ?? ''));
    if (!result.ok) return envFailed(req, reply, knownEnv(b.at) ?? knownEnv(from) ?? homeEnv(cards), result);
    const page = pageBefore(req);
    const location = page === null ? `${envBase(result.name)}/` : renamedPage(page, from, result.name);
    if (wantsJson(req)) return reply.code(302).header('location', location).send({ ok: true, name: result.name });
    return reply.code(302).header('location', location).send();
  });

  /**
   * 環境面板的拖曳排序（public/js/envs.js）。送來整份順序，回寫進去的那一份。
   * 只有那支腳本會送：拖曳本來就要 JS。
   */
  app.post('/envs/order', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return reply.send({ ok: true, order: await orderEnvs(cards, asArray(b.order)) });
  });

  // ---- 維運

  /**
   * v3 §7：側欄的「更新」。取回語料庫的最新版本，再重建索引。
   *
   * 是 POST 不是連結：它有副作用（commit、pull、push、重建），GET 不該有。
   * 會等 git 做完才回應，結果直接畫在這一頁——使用者按下去就是在等這個答案。
   * 表單帶著按下去時所在的環境，結果頁留在那裡；那個環境在取回之後不在了，就回首頁通往的那一個。
   */
  app.post('/update', async (req, reply) => {
    const outcome = await updateCorpus({
      corpusPath: config.corpusPath,
      git,
      index,
      store,
      logger: app.log,
    });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const asked = knownEnv(b.env);
    const env = asked !== null && envList(cards).some((e) => e.name === asked) ? asked : homeEnv(cards);
    return html(reply, shell('update', updateView(outcome), { title: '更新', nav: 'update', env }));
  });

  app.post('/_reindex', async (_req, reply) => reply.send(index.rebuild()));

  app.get('/_health', async (_req, reply) => {
    return reply.send({
      cards_files: countCardFiles(config.corpusPath),
      cards_indexed: index.countCards(),
      unpushed_commits: await git.unpushedCount(),
      git: git.status,
      // 卡片的真相在哪裡：`none` 是本機檔案，`gs://…` 是 bucket。
      store: store.label,
      corpus_path: config.corpusPath,
      index_path: config.indexPath,
    });
  });

  /**
   * App Engine 開新機器時先打這一支（app.yaml 的 inbound_services: warmup）。
   * 語料庫在開始監聽之前就準備好了（見 bootstrap.ts），所以這裡什麼都不用做。
   * /_ah/ 底下不經過 IAP 檢查（見 app.ts）。
   */
  app.get(WARMUP_PATH, async (_req, reply) => reply.code(200).send('ok'));

  app.setNotFoundHandler(async (req, reply) => notFound(req, reply));
}
