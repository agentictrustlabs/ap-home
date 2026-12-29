# Measure the public Home sign-in page

Use this manual benchmark to compare the arrival screen on AP1, AP3 and FaithNet before anyone chooses a method. It ends at the public screen. The [reserved account measurements](reserved-latency.md) cover later steps such as validating a credential and reading a workspace session.

From an installed Home checkout with the pinned Playwright Chromium browser, run one of these commands. If Chromium is missing, install it once with `pnpm exec playwright install chromium`.

```sh
node apps/home/test/public-signin-benchmark.mjs --public=all --pairs=3
node apps/home/test/public-signin-benchmark.mjs --public=ap3 --pairs=5
node apps/home/test/public-signin-benchmark.mjs --local=5373 --pairs=1
```

Select `all`, `ap1`, `ap3` or `faithnet` for the public sites. The local option always uses HTTP on 127.0.0.1. Use a built, running local Home that serves its assets under `/_next/static/`. A development build can add extra requests or require WebSockets. The sample count defaults to three pairs, with a limit of twenty. Run one instance at a time.

## What the browser does

The script rotates site order and visits one page at a time. Each pair starts with an empty Chromium context at a 390 by 844 mobile viewport with reduced motion and service workers disabled. The repeat visit uses a new tab after clearing cookies in that same context, retaining its HTTP cache. A cold context does not clear a CDN or reset a server.

The script never takes login credentials, fills a form or clicks a control. It permits same-origin GET requests for the root page, Next static files, the favicon and the public `/connect/private-agent` options endpoint. It blocks other requests, beacons, new windows and WebSockets. This excludes visitor tracking requests. Ordinary access logs at the serving host still apply. The script emits aggregate JSON only. It saves no traces, page text, request headers, cookie values or response bodies.

## Read the results

Each site has `cold` and `repeat` groups. Each metric includes its sample count, median and nearest-rank p95. With fewer than twenty observations the p95 is the maximum. Missing observations have no effect on timing distributions. Inspect counts before comparing groups. Failed navigations skip the repeat visit, and either a failed navigation or no enabled sign-in control produces a nonzero exit.

- `firstByteMs`, `domReadyMs` and `loadMs` are measured from navigation start to the first response byte, the end of DOMContentLoaded and the end of the load event.
- `firstControlMs`, `enabledControlMs` and `privateLinkMs` mark the first animation frame showing a sign-in control, an enabled sign-in control and a visible link to `/private-agent`, respectively. A visible control does not prove its click handler or provider works.
- `discoveries` counts browser requests to the public options endpoint. `discoveryMs` is the first completed request's duration and `discoveryEndMs` is its completion time from navigation start. When options arrive in the initial page, these may have zero observations. An absent request alone does not prove that private sign-in works.
- `transferBytes` sums the browser's transfer sizes for the document and completed same-origin resources. `cachedResources` counts positive-size resources reporting zero transfer. Revalidation can still transfer headers.
- `blocked` and `errors` count intercepted requests refused by the network filter and uncaught page errors. Each visit is observed through 2.2 seconds after load. A slow or missing private option may fall outside that window.

## Public sample on 29 December 2026

Three pairs per host ran sequentially in headless Chromium 153 from one development machine. All 18 visits showed an enabled sign-in control and the private link, with no uncaught page errors. Each visit had one request blocked by the filter. The table shows medians in milliseconds except for counts and bytes. With three pairs the sample is too small to estimate tail latency.

| Site and visit | First byte | Load | First enabled control | Private link | Options requests | Options duration | Transferred bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AP1 cold | 233 | 709 | 764 | 846 | 1 | 90 | 722,647 |
| AP1 repeat | 82 | 460 | 474 | 539 | 1 | 50 | 18,917 |
| AP3 cold | 201 | 604 | 630 | 722 | 1 | 89 | 679,227 |
| AP3 repeat | 75 | 386 | 398 | 463 | 1 | 40 | 18,529 |
| FaithNet cold | 167 | 948 | 964 | 964 | 0 | — | 722,846 |
| FaithNet repeat | 38 | 471 | 490 | 490 | 0 | — | 5,138 |

The private link appeared in the same frame as the first enabled control on FaithNet. AP1 and AP3 requested options on every visit. These observations concern the public sites as served at measurement time. They do not identify which commit was deployed.
