// Lassi stock bot: checks Amul's shop for one pincode and sends a Telegram message
// when Protein Plain Lassi or Protein Rose Lassi comes into stock, with any coupon codes Amul lists.
// Runs on GitHub Actions every 15 minutes. Needs one secret: TELEGRAM_BOT_TOKEN.
import { chromium } from 'playwright-core';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const PIN = process.env.PINCODE || '800010';
const PRODUCTS = [
  { key: 'plain', name: 'Protein Plain Lassi', slug: 'amul-high-protein-plain-lassi-200-ml-or-pack-of-30' },
  { key: 'rose', name: 'Protein Rose Lassi', slug: 'amul-high-protein-rose-lassi-200-ml-or-pack-of-30' },
];
const link = p => 'https://shop.amul.com/en/product/' + p.slug;
const wait = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Runs inside Amul's product page and says what the page shows.
// Note: a sold out page still has an "Add to Cart" button, only disabled.
const READER = function (pin) {
  function out(s, extra) { var o = extra || {}; o.s = s; return JSON.stringify(o); }
  function vis(e) { return !!(e && e.getClientRects().length); }
  try {
    if (/just a moment|attention required/i.test(document.title)) return out('blocked');
    if (!document.body || document.readyState === 'loading') return out('wait');
    var w = window, now = Date.now();
    if (w.__laClicked) {                       // pincode chosen, waiting for the page to reload itself
      if (now - w.__laClicked > 12000 && localStorage.getItem('pincode') === pin) location.reload();
      return out('wait', { step: 'saving' });
    }
    if (localStorage.getItem('pincode') !== pin) {
      var box = document.querySelector('#search');
      if (!vis(box)) return out('wait', { step: 'opening' });
      var hit = Array.prototype.filter.call(document.querySelectorAll('#automatic a.searchitem-name'),
        function (a) { return a.textContent.trim() === pin; })[0];
      if (hit) { w.__laClicked = now; hit.click(); return out('wait', { step: 'saving' }); }
      if (!w.__laTyped || now - w.__laTyped > 5000) {
        w.__laTries = (w.__laTries || 0) + 1;
        if (w.__laTries > 5) return out('badpin');
        w.__laTyped = now;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, '');
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, pin);
        ['input', 'keyup', 'change'].forEach(function (t) { box.dispatchEvent(new Event(t, { bubbles: true })); });
      }
      return out('wait', { step: 'pincode' });
    }
    var h1 = Array.prototype.filter.call(document.querySelectorAll('h1'), function (h) { return /product-name/.test(h.className); })[0];
    if (!h1) return /not a functioning page/i.test(document.body.innerText) ? out('missing') : out('wait', { step: 'product' });
    // Only the main product counts. Related products further down have their own ADD buttons.
    function main(sel) {
      return Array.prototype.filter.call(document.querySelectorAll('.product_page ' + sel),
        function (e) { return !e.closest('.product-grid-item'); });
    }
    var info = { name: h1.innerText.trim() };
    var root = h1.closest('.product') || document.body;
    var m = /MRP\s*(₹\s*[\d,.]+)/.exec(root.innerText.replace(/\s+/g, ' '));
    if (m) info.price = m[1].replace(/\s/g, '');
    var sold = main('.alert').some(function (e) { return vis(e) && /sold\s*out|out of stock/i.test(e.innerText); });
    var cart = main('.cart-checkout a, .cart-checkout button').filter(function (e) { return vis(e) && /add to cart/i.test(e.innerText); });
    var live = cart.some(function (e) { 
      // An in-stock button carries disabled="0", a sold-out one disabled="true" plus a "disabled" class.
      return !e.classList.contains('disabled') && !/^(|true|disabled|1)$/i.test(e.getAttribute('disabled') === null ? '0' : e.getAttribute('disabled')); });
    if (sold || (cart.length && !live)) return out('out', info);
    if (live) return out('in', info);
    return out('wait', { step: 'button' });
  } catch (e) { return out('wait', { err: String(e) }); }
};

async function checkOne(page, product) {
  await page.goto(link(product), { waitUntil: 'commit', timeout: 45000 });
  const end = Date.now() + 75000;
  let last = '', same = 0;
  while (Date.now() < end) {
    await wait(1000);
    let r;
    try { r = JSON.parse(await page.evaluate(`(${READER})(${JSON.stringify(PIN)})`)); } catch { continue; } // page is reloading
    if (r.s === 'wait') { last = ''; same = 0; continue; }
    same = r.s === last ? same + 1 : 1;
    last = r.s;
    const need = r.s === 'in' || r.s === 'out' ? 2 : r.s === 'blocked' ? 20 : 5; // believe it once the page has settled
    if (same < need) continue;
    if (r.s === 'badpin') throw new Error('Amul does not list pincode ' + PIN);
    if (r.s === 'blocked') throw new Error("Amul's shop is not letting this server in");
    return r;
  }
  throw new Error("Amul's shop did not load");
}

// Puts one pack in a throwaway guest cart and reads the coupon list shown there. Nothing is ordered.
async function readCoupons(page, product) {
  try {
    await page.goto(link(product), { waitUntil: 'domcontentloaded', timeout: 45000 });
    const added = page.waitForResponse(r => /addItem/.test(r.url()) && r.ok(), { timeout: 45000 });
    added.catch(() => {});
    await page.locator('.product_page .cart-checkout a, .product_page .cart-checkout button')
      .filter({ hasText: /add to cart/i }).first().click({ timeout: 30000 });
    await added;
    const listed = page.waitForResponse(r => /listCoupons/.test(r.url()) && r.ok(), { timeout: 45000 });
    listed.catch(() => {});
    await page.goto('https://shop.amul.com/en/cart', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const data = await (await listed).json();
    if (!Array.isArray(data.records)) return null;
    await wait(2000);
    const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    const auto = [...text.matchAll(/\(([^()]*\boff\b[^()]*?):\s*-\s*₹[\d,.]+\s*\)/gi)].map(m => m[1].trim());
    return {
      codes: data.records.filter(r => r.coupon_code).map(r => ({
        code: String(r.coupon_code), about: String(r.description || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) })),
      auto: [...new Set(auto)],
    };
  } catch (e) { console.log('Coupons not read:', e.message.split('\n')[0]); return null; }
}

function couponText(c) {
  if (!c) return 'Coupons: could not be read this time';
  const lines = c.codes.length
    ? c.codes.map(x => `Coupon: <code>${esc(x.code)}</code>${x.about ? ' (' + esc(x.about) + ')' : ''}`)
    : ["Coupon: none on Amul's list right now"];
  for (const a of c.auto) lines.push('Already applied: ' + esc(a));
  return lines.join('\n');
}

const WORDS = { in: '🟢 In stock', out: '🔴 Sold out', missing: '⚪ Not listed for this pincode' };
const price = r => (r.price ? `\n${esc(r.price)} for 30 packs` : '');
const buttons = list => ({ inline_keyboard: list.map(p => [{ text: 'Buy ' + p.name, url: link(p) }]) });

export async function run({ token, api = 'https://api.telegram.org', stateFile = 'state.json', launch = { channel: 'chrome' }, onPage } = {}) {
  if (!token) throw new Error('Add the TELEGRAM_BOT_TOKEN secret first, under Settings, Secrets and variables, Actions.');
  const tg = async (method, body = {}) => {
    const r = await fetch(`${api}/bot${token}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) })
      .catch(() => { throw new Error(`Telegram could not be reached (${method})`); });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
    return j.result;
  };

  // The repository is public, so your chat number is stored locked with the bot token.
  const key = crypto.createHash('sha256').update(token).digest();
  const lock = s => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const d = Buffer.concat([c.update(String(s)), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
  const unlock = s => { try { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString(); } catch { return ''; } };

  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  if (state.pin !== PIN) state = { chat: state.chat, pin: PIN };
  state.stock ||= {};
  let chat = state.chat ? unlock(state.chat) : '';
  const save = () => {
    state.month = new Date().toISOString().slice(0, 7); // one small change a month keeps GitHub's schedule alive
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + '\n');
  };
  const say = (text, keyboard) => tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: keyboard });

  // 1. Read what you typed to the bot since the last run.
  const updates = await tg('getUpdates', { timeout: 0, allowed_updates: ['message'] });
  let asked = false;
  for (const u of updates) {
    const m = u.message, cmd = (m?.text || '').trim().toLowerCase().split(/[\s@]/)[0];
    if (!m || m.chat.type !== 'private') continue;
    if (cmd === '/start' && !chat) {
      chat = String(m.chat.id); state.chat = lock(chat); asked = true;
      await tg('setMyCommands', { commands: [{ command: 'status', description: 'Stock and coupons' }, { command: 'stop', description: 'Stop alerts' }] });
    } else if (String(m.chat.id) !== chat) continue; // only the first person to press Start is served
    else if (cmd === '/stop') { await say('Alerts stopped. Send /start to turn them on again.'); chat = ''; delete state.chat; asked = false; }
    else if (cmd === '/status' || cmd === '/start') asked = true;
  }
  save();
  if (updates.length) await tg('getUpdates', { offset: updates.at(-1).update_id + 1, timeout: 0 }); // mark as read
  if (!chat) { console.log('Nobody is linked. Open your bot in Telegram, press Start, then run this again.'); return state; }

  // 2. Check both products.
  const browser = await chromium.launch(launch);
  try {
    const page = await browser.newPage({ viewport: { width: 412, height: 900 } });
    if (onPage) await onPage(page);
    const now = {};
    for (const p of PRODUCTS) { now[p.key] = await checkOne(page, p); console.log(p.name, now[p.key].s); }

    const inStock = PRODUCTS.filter(p => now[p.key].s === 'in');
    const fresh = inStock.filter(p => state.stock[p.key] !== 'in');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    // 3. Coupons are read only when there is something to tell you, or once a day while in stock.
    let coupons = null, newCodes = [];
    const wantCoupons = inStock.length && (asked || fresh.length || state.couponDay !== today);
    if (wantCoupons) {
      coupons = await readCoupons(page, fresh[0] || inStock[0]);
      if (coupons) {
        newCodes = coupons.codes.filter(c => !(state.codes || []).includes(c.code));
      }
    }

    if (fresh.length) {
      await say(fresh.map(p => `🟢 <b>${p.name} is in stock</b>${price(now[p.key])}`).join('\n\n')
        + `\n\nPincode ${PIN}\n${couponText(coupons)}`, buttons(fresh));
    } else if (asked) {
      await say(PRODUCTS.map(p => `<b>${p.name}</b>\n${WORDS[now[p.key].s]}${price(now[p.key])}`).join('\n\n')
        + `\n\nPincode ${PIN}` + (inStock.length ? '\n' + couponText(coupons) : '') + '\nI will message you when something comes into stock.',
        inStock.length ? buttons(inStock) : undefined);
    } else if (newCodes.length) {
      await say(`🏷 <b>New coupon on Amul's list</b>\n${couponText(coupons)}`, buttons(inStock));
    }

    // Remember only after the message has gone out, so a failed send is tried again.
    for (const p of PRODUCTS) state.stock[p.key] = now[p.key].s;
    if (coupons) { state.codes = coupons.codes.map(c => c.code); state.couponDay = today; }
    delete state.failingSince; delete state.failWarned;
  } catch (e) {
    const why = /^page\./.test(e.message) ? "Amul's shop did not load" : e.message.split('\n')[0];
    console.log('Check failed:', why);
    state.failingSince ||= Date.now();
    if (asked) await say('Could not check just now: ' + esc(why) + '. I will keep trying.');
    else if (Date.now() - state.failingSince > 6 * 3600e3 && !state.failWarned) {
      await say('⚠️ I have not been able to check stock for 6 hours.\nReason: ' + esc(why)); state.failWarned = true;
    }
  } finally { await browser.close(); save(); }
  return state;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run({ token: process.env.TELEGRAM_BOT_TOKEN }).catch(e => { console.error(e.message); process.exit(1); });
