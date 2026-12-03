'use strict';
/* 杭州日结岗位 - 云端采集脚本
 * 运行在 GitHub Actions，每 12 分钟一次。抓取 58 移动端杭州各区岗位，
 * 与仓库 data/jobs.json 增量合并，招满/过期自动下架，结果写回仓库。
 * 纯 Node、无第三方依赖、无需浏览器、不编造联系方式。
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const JOBS = path.join(ROOT, 'data', 'jobs.json');
const OFFLINE = path.join(ROOT, 'data', 'offline.json');
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile Safari/604.1';

// 15 个杭州地区频道
const AREAS = {
  hz: '杭州', hzshangcheng: '上城', gongshu: '拱墅', xihuqu: '西湖',
  binjiang: '滨江', xiaoshan: '萧山', yuhang: '余杭', fuyangshi: '富阳',
  linpingqu: '临平', qtxq: '钱塘', linanshi: '临安', tonglu: '桐庐',
  jiandeshi: '建德', chunan: '淳安'
};
// 每个频道搜索的关键词（轮换，避免高频）
const KWS = ['日结', '兼职', '临时工', '服务员', '快递', '分拣', '配送', '收银', '促销', '司机'];

// 严格清洗：线上刷单/代练/代理类，一律剔除——这是"垃圾成色"的根源
const GRAY = [
  '代练','代发','转发','录单','抖音','快手','点赞','刷单','刷钻','小说','挂机','居家','手机可做','线上可做','线上客服','在家','图文','原神','洛克','永劫','三角洲','鸣潮','游戏代练','淘宝刷','京东刷','返利','佣金','注册APP','投资','博彩','游戏代肝','米哈游',
  '闲鱼','拼多多','淘宝','京东','电商','代理','加盟','创业','躺赚','被动收入','挂机赚钱','点赞员','关注','拉新','引流','推广员','众包','悬赏','任务平台','app推广','APP推广','日入','月入过万','轻松赚','无门槛高薪'
];
// 非日结线下实体岗也剔除（司机/销售/客服等常是招聘转外包）
const NONDAY = ['销售','业务员','BD','教育','课程顾问','金融','贷款','保险','房产中介','二手车','销售代表','电话销售','网销','客服','软件销售','翻译','设计','logo','会计','出纳','律师','主播','模特经纪','场内运营','前台'];
const OUT = ['上海','苏州','宁波','外地','随船','海运','北京','南京','广州','深圳','成都','武汉','长沙','西安','郑州','合肥','无锡','常州','嘉兴','绍兴','湖州'];
function isJunk(t) {
  return GRAY.some(k => t.includes(k)) || NONDAY.some(k => t.includes(k)) || OUT.some(k => t.includes(k));
}

function clean(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}
function districtOf(area, channel) {
  if (channel && AREAS[channel] && AREAS[channel] !== '杭州') return AREAS[channel];
  const s = String(area);
  const map = { '上城':'上城','拱墅':'拱墅','西湖':'西湖','滨江':'滨江','萧山':'萧山','余杭':'余杭','富阳':'富阳','临平':'临平','钱塘':'钱塘','临安':'临安','桐庐':'桐庐','建德':'建德','淳安':'淳安','江干':'上城','下城':'拱墅','下沙':'钱塘','金沙湖':'钱塘','钱江':'钱塘','武林':'拱墅','天水':'拱墅','朝晖':'拱墅' };
  for (const k of Object.keys(map)) if (s.includes(k)) return map[k];
  return '杭州';
}
function settleOf(pay) {
  const s = String(pay);
  if (s.includes('日结') || s.includes('现结') || s.includes('当天') || s.includes('下班发')) return '日结';
  if (s.includes('天') || s.includes('小时')) return '完工结';
  return '面议';
}
function normalizeTitle(t) {
  return String(t || '').replace(/[\s（）()·\-—/、,，。\[\]【】]/g, '').toLowerCase();
}

// 解析移动端列表页 HTML
function parse(html, channel) {
  const out = [];
  const dls = html.split('<dl>').slice(1);
  for (const chunk of dls) {
    const tm = chunk.match(/<strong class="company_name">([\s\S]*?)<\/strong>/);
    const pm = chunk.match(/<span class="price">([\s\S]*?)<\/span>/);
    if (!tm || !pm) continue;
    const title = clean(tm[1]);
    let pay = clean(pm[1]).replace(/_/g, '-');
    const unitM = chunk.match(/<em>([^<]*元[^<]*)<\/em>/);
    if (unitM && !pay.includes('元')) pay += clean(unitM[1]);
    const posM = chunk.match(/<span class="pos">([\s\S]*?)<\/span>/);
    const area = posM ? clean(posM[1]) : '杭州';
    let company = '';
    const attr2 = chunk.match(/<dd class="attr2">([\s\S]*?)<\/dd>/);
    if (attr2) {
      const spans = [...attr2[1].matchAll(/<span>([\s\S]*?)<\/span>/g)].map(m => clean(m[1]));
      company = spans.length > 1 ? spans[spans.length - 1] : '';
    }
    const urlM = chunk.match(/href=['"](https?:\/\/m\.58\.com\/[^'"]+\.shtml[^'"]*)/);
    const url = urlM ? urlM[1] : 'https://m.58.com/hz/jianzhi/';
    // 岗位ID：从 URL 提取，或从 infoid 属性
    let infoid = '';
    const idM = url.match(/\/(\d{10,})x\.shtml/);
    if (idM) infoid = idM[1];
    out.push({ title, pay, area, company, url, infoid, channel });
  }
  return out;
}

async function httpGet(url, retries = 2) {
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      if (r.status === 200) return await r.text();
    } catch (e) {}
    if (i < retries) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
  }
  return '';
}

function readJson(file, fallback) {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : fallback; }
  catch (e) { return fallback; }
}
// 原子写：先写临时文件再 rename，云端中断也不损坏数据
function atomicWrite(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
// 三级自愈：主库损坏时从 .bak / .bak2 回滚
function readJobsSafe() {
  const files = [JOBS, JOBS + '.bak', JOBS + '.bak2'];
  for (const f of files) {
    const v = readJson(f, null);
    if (v && v.length >= 50) return v;
  }
  return [];
}
function backupAndWrite(arr) {
  try {
    const cur = readJson(JOBS, null);
    if (cur && cur.length >= 50) {
      const b1 = readJson(JOBS + '.bak', null);
      if (b1 && b1.length >= 50) atomicWrite(JOBS + '.bak2', JSON.stringify(b1, null, 1));
      atomicWrite(JOBS + '.bak', JSON.stringify(cur, null, 1));
    }
  } catch (e) {}
  atomicWrite(JOBS, JSON.stringify(arr, null, 1));
}

async function collect() {
  const now = new Date();
  const date = String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  const hour = now.getHours();
  const all = new Map();
  let reqCount = 0;

  // 全市 × 核心词（每轮固定 5 个，保证基础量）
  const core = ['日结', '兼职', '服务员', '快递', '临时工'];
  for (const kw of core) {
    const html = await httpGet('https://m.58.com/hz/jianzhi/?key=' + encodeURIComponent(kw));
    reqCount++;
    for (const it of parse(html, 'hz')) {
      if (isJunk(it.title)) continue;
      if (it.infoid && !all.has(it.infoid)) all.set(it.infoid, it);
      else if (!it.infoid && !all.has(it.title)) all.set(it.title, it);
    }
    await new Promise(r => setTimeout(r, 400));
  }

  // 14 个区 × 1 个轮换词（按小时轮换，覆盖全地区）
  const channels = Object.keys(AREAS).filter(k => k !== 'hz');
  for (const ch of channels) {
    const kw = KWS[(hour + channels.indexOf(ch)) % KWS.length];
    const html = await httpGet(`https://m.58.com/${ch}/jianzhi/?key=` + encodeURIComponent(kw));
    reqCount++;
    for (const it of parse(html, ch)) {
      if (isJunk(it.title)) continue;
      if (it.infoid && !all.has(it.infoid)) all.set(it.infoid, it);
      else if (!it.infoid && !all.has(it.title)) all.set(it.title, it);
    }
    await new Promise(r => setTimeout(r, 400));
  }

  console.log(`采集：请求 ${reqCount} 次，去重后 ${all.size} 条`);
  return [...all.values()].map(it => ({
    title: it.title,
    district: districtOf(it.area, it.channel),
    area: it.area,
    pay: it.pay,
    settle: settleOf(it.pay),
    cat: '其他',
    content: `${it.company || '商家'}发布，${it.pay}，具体工作内容见原文`,
    time: '见原文',
    condition: '详见招聘信息',
    contact: '58同城在线沟通（见原文）',
    company: it.company,
    source: '58同城·' + (it.company || '商家'),
    date,
    url: it.url,
    infoid: it.infoid
  }));
}

// 增量合并 + 自动下架
function merge(fresh) {
  const old = readJobsSafe();
  const offline = readJson(OFFLINE, []);
  const now = Date.now();
  const KEEP_DAYS = 21;

  const titles = new Set(old.map(j => normalizeTitle(j.title)));
  const urls = new Set(old.map(j => j.url).filter(Boolean));
  let added = 0;

  // 记录本轮抓到的岗位（用标题+URL）
  const freshKeys = new Set();
  for (const j of fresh) {
    freshKeys.add(normalizeTitle(j.title));
    if (j.url) freshKeys.add(j.url);
    if (!j.title) continue;
    const k = normalizeTitle(j.title);
    if (titles.has(k)) continue;
    if (j.url && urls.has(j.url)) continue;
    old.push(j); titles.add(k); if (j.url) urls.add(j.url); added++;
  }

  // 下架：本轮未抓到 且 发布日期超过 KEEP_DAYS 天 的静态源岗位
  let offlined = 0;
  const kept = [];
  for (const j of old) {
    const inFresh = freshKeys.has(normalizeTitle(j.title)) || (j.url && freshKeys.has(j.url));
    let stale = false;
    if (j.date) {
      const [m, d] = j.date.split('-').map(Number);
      if (m && d) {
        const t = new Date(now); t.setMonth(m - 1); t.setDate(d);
        if (now - t.getTime() > KEEP_DAYS * 86400000) stale = true;
      }
    }
    if (!inFresh && stale) {
      offline.push({ ...j, _offReason: '超过21天未更新', _offAt: new Date().toISOString() });
      offlined++;
    } else {
      kept.push(j);
    }
  }

  atomicWrite(OFFLINE, JSON.stringify(offline, null, 1));
  backupAndWrite(kept);
  return { added, offlined, total: kept.length, fetched: fresh.length };
}

(async () => {
  const t0 = Date.now();
  try {
    const fresh = await collect();
    const res = merge(fresh);
    console.log('RESULT ' + JSON.stringify({ ok: true, ...res, ms: Date.now() - t0 }));
  } catch (e) {
    console.error('ERROR ' + e.stack);
    process.exitCode = 1;
  }
})();
