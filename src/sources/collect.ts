import { load } from "cheerio";
import type { Result, SourceId } from "../domain.js";
import { instantSchema } from "../domain.js";
import { origins } from "../http.js";
import type { createHttp, Page } from "../http.js";
import { combineParsed } from "../parse.js";
import type { Diagnostic, ParsedSource } from "../parse.js";
import { chicagoDate, datesFrom, englishDate, inDateWindow, scheduleDays } from "../time.js";
import { parseHeights, parseHeightsCalendar } from "./heights.js";
import { parseRiverview, parseRiverviewSpecials } from "./riverview.js";
import { parseParkway } from "./parkway.js";
import { parseTrylon } from "./trylon.js";
import { parseMain } from "./main.js";
import { parseMann, mannDays } from "./mann.js";

type Http = ReturnType<typeof createHttp>;

export async function collectSource(source: SourceId, http: Http, firstDate: string) {
  const pages: Page[] = [];
  const notes: Diagnostic[] = [];
  const results: Result<ParsedSource, string>[] = [];
  const dates = datesFrom(firstDate, scheduleDays);
  const lastDate = dates.at(-1)!;
  const window = { firstDate, lastDate };
  const warn = (message: string) => notes.push({ kind: "warning", record: "coverage", message });
  const get = async (path: string, kind: "html" | "calendar" | "json" = "html") => {
    const page = await http.request(path, kind); pages.push(page); return page.body;
  };
  const links = (html: string, match: RegExp) => {
    const $ = load(html);
    return [...new Set($("a[href]").toArray().map(el => {
      const url = new URL($(el).attr("href")!, origins[source]);
      return url.origin === origins[source] && !url.username && !url.password && !url.search && match.test(url.pathname) ? url.pathname : "";
    }).filter(Boolean))];
  };
  const refresh = async (paths: string[]) => {
    const found: Record<string, string> = {};
    // Refresh missing/oldest pages first so later dates also get a turn within the budget.
    paths.sort((a, b) => (http.cached(a)?.checkedAt ?? 0) - (http.cached(b)?.checkedAt ?? 0));
    for (const path of paths) {
      const page = http.remaining() ? await http.request(path, "html") : http.cached(path);
      if (page) { found[path] = page.body; pages.push(page); }
      else warn(`Request limit: ${path} was not checked; coverage is incomplete.`);
    }
    return found;
  };
  await http.checkRobots();
  switch (source) {
    case "trylon": {
      const query = new URLSearchParams({ yr: firstDate.slice(0, 4), month: String(Number(firstDate.slice(5, 7))) });
      if (firstDate.slice(0, 7) !== lastDate.slice(0, 7)) {
        query.set("nyr", lastDate.slice(0, 4));
        query.set("nmonth", String(Number(lastDate.slice(5, 7))));
      }
      results.push(parseTrylon(await get(`/feed/my-calendar-ics/?${query}`, "calendar")));
      warn("Calendar export only; check the venue for ticket availability.");
      break;
    }
    case "heights": {
      const home = await get("/");
      results.push(parseHeights(home));
      const path = links(home, /^\/calendar\/?$/)[0];
      if (!path) throw new Error("Heights calendar link missing");
      const calendar = await get(path);
      results.push(parseHeightsCalendar(calendar, window));
      const title = load(calendar)("title").text();
      const match = title.match(/^([A-Za-z]+) (\d{4}) \| Heights Theater$/);
      if (!match) throw new Error("Missing Heights calendar month");
      const currentMonth = englishDate(`${match[1]} 1, ${match[2]}`).slice(0, 7);
      for (const month of new Set(dates.map(date => date.slice(0, 7)))) {
        if (month === currentMonth) continue;
        const next = links(calendar, /^\/calendar\/[a-z]+\/\d{4}$/).find(path => {
          const [, , name, year] = path.split("/");
          return englishDate(`${name} 1, ${year}`).startsWith(month);
        });
        if (!next) throw new Error(`Heights calendar link missing for ${month}`);
        results.push(parseHeightsCalendar(await get(next), window));
      }
      break;
    }
    case "riverview": {
      const home = await get("/");
      results.push(parseRiverview(home, {}, firstDate));
      const special = links(home, /^\/specialscreening\/?$/)[0];
      if (special) results.push(parseRiverviewSpecials(await get(special), home));
      else warn("Special Screenings link missing; specials were not checked.");
      const dated = links(home, /^\/base\/index\/\d{4}-\d{2}-\d{2}$/)
        .filter(path => path.slice(-10) !== firstDate && inDateWindow(path.slice(-10), window)).sort();
      const daily = await refresh(dated);
      for (const [path, html] of Object.entries(daily)) results.push(parseRiverview(html, {}, path.slice(-10)));
      warn(`Daily navigation extends through ${dated.at(-1)?.slice(-10) ?? firstDate}; dates without published listings are unverified.`);
      break;
    }
    case "parkway": {
      const listing = await get("/movies");
      const parsed = parseParkway(listing);
      if (parsed.kind === "err") throw new Error(parsed.error);
      const paths = [...new Set(parsed.value.screenings.filter(item => {
        const date = chicagoDate(item.start.at); return inDateWindow(date, window);
      }).map(item => new URL(item.eventUrl).pathname))];
      const details = await refresh(paths);
      results.push(parseParkway(listing, details));
      break;
    }
    case "grandview":
    case "highland": {
      const venue = source === "grandview" ? "grandview-1-2" : "highland-1-2";
      const path = (day: number) => `/?theatre=${venue}&day=${day}`;
      const first = await get(path(0));
      results.push(parseMann(first, source, firstDate));
      const available = mannDays(first).filter(day => day > 0 && day < scheduleDays);
      // One robots check plus at most five date pages per source per run.
      const additional = available.slice(0, Math.max(0, http.remaining()));
      for (const day of additional) {
        const date = dates[day]!;
        results.push(parseMann(await get(path(day)), source, date));
      }
      if (available.length > additional.length || available.length < scheduleDays - 1) {
        warn(`Mann published ${available.length + 1} selectable dates; other dates are unverified.`);
      }
      break;
    }
    case "main": {
      const query = new URLSearchParams({ start_date: firstDate, end_date: datesFrom(firstDate, scheduleDays + 1).at(-1)!, _locale: "user" });
      results.push(parseMain(await get(`/wp-json/gecko-theme/v1/calendar-events?${query}`, "json")));
      warn("Future dates without published showtimes remain unverified; events at other venues are excluded.");
      break;
    }
  }
  const result = combineParsed(results);
  return { result: result.kind === "ok" ? { kind: "ok" as const,
    value: { ...result.value, diagnostics: [...result.value.diagnostics, ...notes] } } : result,
    responseAt: instantSchema.parse(new Date(Math.min(...pages.map(page => page.responseAt))).toISOString()) };
}
