import { chromium } from "playwright";
const browser = await chromium.launch();
const base = process.env.BASE || "http://127.0.0.1:4002/hapsu";
const PREFIX = process.env.PREFIX || "";
const ONLY = process.env.ONLY_LANDING === "1";
const pages = {
  landing: "/",
  quick: "/start/quick-start/",
  tools: "/reference/mcp-tools/",
  cli: "/reference/cli/",
  sql: "/analyze/sql-guide/",
  costs: "/operate/costs-and-quotas/",
};
const widths = [360, 390, 430, 768, 1024, 1440];
const shoot = (w, theme, name) => name === "landing" && (w === 360 || w === 390 || w === 768 || w === 1440);
const _old = (w, theme, name) =>
  (name === "landing") ||
  (w === 390) ||
  (w === 360 && theme === "light") ||
  (w === 768 && theme === "light" && (name === "quick" || name === "tools"));
const report = [];
for (const w of widths) {
  for (const theme of ["light", "dark"]) {
    for (const [name, path] of Object.entries(pages)) {
      if (ONLY && name !== "landing") continue;
      const context = await browser.newContext({
        viewport: { width: w, height: 844 },
        colorScheme: theme,
        deviceScaleFactor: w >= 768 ? 1 : 2,
        isMobile: w < 768,
        hasTouch: true,
      });
      await context.addInitScript((t) => localStorage.setItem("starlight-theme", t), theme);
      const page = await context.newPage();
      await page.goto(base + path, { waitUntil: "networkidle" });
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const vw = window.innerWidth;
        const clipped = (el) => {
          for (let p = el.parentElement; p; p = p.parentElement) {
            const o = getComputedStyle(p).overflowX;
            if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") {
              const pr = p.getBoundingClientRect();
              if (pr.right <= vw + 1) return true;
            }
          }
          return false;
        };
        const label = (el) =>
          el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") +
          (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
        const over = [];
        for (const el of document.querySelectorAll("body *")) {
          const rc = el.getBoundingClientRect();
          if (rc.width === 0 || rc.height === 0) continue;
          const st = getComputedStyle(el);
          if (st.visibility === "hidden" || st.display === "none") continue;
          if ((rc.right > vw + 1 || rc.left < -1) && !clipped(el)) over.push(`${label(el)} [${Math.round(rc.left)},${Math.round(rc.right)}]`);
        }
        const smallTargets = [];
        for (const el of document.querySelectorAll("header a, header button, .hp-hero a, .hp-hero button, starlight-menu-button button, .pagination-links a")) {
          const rc = el.getBoundingClientRect();
          if (rc.width === 0) continue;
          if (rc.height < 32 || rc.width < 32) smallTargets.push(`${label(el)} ${Math.round(rc.width)}x${Math.round(rc.height)}`);
        }
        const pres = [...document.querySelectorAll("pre")].map((p) => {
          const st = getComputedStyle(p);
          return { ox: st.overflowX, sw: p.scrollWidth, cw: p.clientWidth, right: Math.round(p.getBoundingClientRect().right) };
        }).filter((x) => x.sw > x.cw && !(x.ox === "auto" || x.ox === "scroll"));
        const tables = [...document.querySelectorAll("table")].map((t) => {
          const rc = t.getBoundingClientRect();
          return { right: Math.round(rc.right), scroll: getComputedStyle(t).overflowX, sw: t.scrollWidth, cw: t.clientWidth };
        });
        let minFont = 99, minFontEl = "";
        const walker = document.createTreeWalker(document.querySelector("main") || document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (!n.textContent.trim()) continue;
          const el = n.parentElement;
          const rc = el.getBoundingClientRect();
          if (rc.width === 0) continue;
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (fs < minFont) { minFont = fs; minFontEl = label(el) + " " + n.textContent.trim().slice(0, 30); }
        }
        return {
          scrollW: document.documentElement.scrollWidth, vw,
          over: over.slice(0, 15), overCount: over.length,
          smallTargets: smallTargets.slice(0, 10), presNoScroll: pres, tables, minFont, minFontEl,
        };
      });
      report.push({ w, theme, name, ...r });
      if (shoot(w, theme, name)) {
        await page.screenshot({ path: `/tmp/shots/${PREFIX}${name}-${w}-${theme}.jpg`, fullPage: true, type: "jpeg", quality: 70 });
      }
      if (name === "quick" && w <= 430) {
        const btn = page.getByRole("button", { name: "Menu" });
        if (await btn.isVisible()) {
          await btn.click();
          await page.waitForTimeout(400);
          const menu = await page.evaluate(() => {
            const nav = document.querySelector("#starlight__sidebar");
            const rc = nav?.getBoundingClientRect();
            return { expanded: document.body.hasAttribute("data-mobile-menu-expanded"), navW: rc && Math.round(rc.width), navH: rc && Math.round(rc.height), scrollW: document.documentElement.scrollWidth };
          });
          report.push({ w, theme, name: "menu", ...menu });
          if (w === 390 || (w === 360 && theme === "light")) {
            await page.screenshot({ path: `/tmp/shots/menu-${w}-${theme}.jpg`, type: "jpeg", quality: 70 });
          }
        } else {
          report.push({ w, theme, name: "menu", error: "menu button not visible" });
        }
      }
      await context.close();
    }
  }
}
console.log("@@REPORT" + PREFIX + " " + JSON.stringify(report));
await browser.close();
