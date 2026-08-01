const express = require('express');
const axios = require('axios');
const cors = require('cors');
const cheerio = require('cheerio');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const axiosInstance = axios.create({
    timeout: 15000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-IN,en-US;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate, br',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1',
        'Cache-Control': 'max-age=0',
        'Referer': 'https://www.flipkart.com/',
        'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
    }
});

async function expandUrl(url) {
    // Only skip expansion when the URL is ALREADY a product or review page.
    // Testing the domain alone was wrong: short links live on flipkart.com too
    // (https://dl.flipkart.com/s/XXXX), so they matched the guard and were
    // returned unexpanded, which meant they never gained the /p/ segment.
    if (url.includes('/p/') || url.includes('/product-reviews/')) return url;
    try {
        const response = await axiosInstance.get(url, { maxRedirects: 10 });
        return response.request.res?.responseUrl || response.config?.url || url;
    } catch (error) {
        return error.request?.res?.responseUrl || url;
    }
}

function getReviewsBaseUrl(expandedUrl) {
    try {
        const urlObj = new URL(expandedUrl);
        if (urlObj.pathname.includes('/p/')) {
            urlObj.pathname = urlObj.pathname.replace('/p/', '/product-reviews/');
        }
        urlObj.searchParams.delete('reviewId');
        urlObj.searchParams.delete('page');
        return urlObj.toString();
    } catch {
        let result = expandedUrl;
        if (result.includes('/p/')) result = result.replace('/p/', '/product-reviews/');
        return result;
    }
}

function buildPageUrl(baseUrl, page) {
    try {
        const urlObj = new URL(baseUrl);
        urlObj.searchParams.set('page', page);
        // Sort by most recent so new reviews appear early in the search
        if (!urlObj.searchParams.has('sortOrder')) {
            urlObj.searchParams.set('sortOrder', 'MOST_RECENT');
        }
        return urlObj.toString();
    } catch {
        const sep = baseUrl.includes('?') ? '&' : '?';
        return `${baseUrl}${sep}page=${page}&sortOrder=MOST_RECENT`;
    }
}

function buildReviewUrl(baseUrl, reviewId) {
    try {
        const urlObj = new URL(baseUrl);
        urlObj.searchParams.set('reviewId', reviewId);
        return urlObj.toString();
    } catch {
        const sep = baseUrl.includes('?') ? '&' : '?';
        return `${baseUrl}${sep}reviewId=${reviewId}`;
    }
}

// Extract reviewer names from Flipkart's server-rendered HTML.
// Flipkart renders each reviewer as: <div dir="auto">NAME</div><div dir="auto">, CITY</div>
// We identify name divs by checking that the immediately following sibling div starts with ","
function extractNamesFromHtml($) {
    const names = [];
    $('div[dir="auto"]').each((i, el) => {
        const text = $(el).text().trim();
        const next = $(el).next('div[dir="auto"]');
        const nextText = next.text().trim();
        if (
            text.length > 0 &&
            text.length < 70 &&
            !text.startsWith(',') &&
            next.length > 0 &&
            nextText.startsWith(',')
        ) {
            // Collapse multiple spaces (Flipkart HTML often has "Priya  Singh" with double space)
            names.push(text.replace(/\s+/g, ' ').trim());
        }
    });
    return names;
}

// Extract the actual review permalinks from window.__INITIAL_STATE__ JSON.
// Each review slot has a `.value.url` like "/reviews/PRODUCT_REF:RATING?reviewId=UUID".
// These are the real Flipkart review permalinks — NOT the ?reviewId= product-reviews URL.
function extractReviewPermalinksInOrder(html) {
    try {
        const marker = 'window.__INITIAL_STATE__ = ';
        const start = html.indexOf(marker);
        if (start < 0) return [];
        const jsonStart = start + marker.length;
        const jsonEnd = html.indexOf('</script>', jsonStart);
        const state = JSON.parse(html.substring(jsonStart, jsonEnd).trim().replace(/;$/, ''));

        const slots = state?.multiWidgetState?.widgetsData?.slots;
        if (!slots) return [];

        const urls = [];
        const keys = Object.keys(slots).map(Number).sort((a, b) => a - b);
        for (const key of keys) {
            const url = slots[key]?.slotData?.widget?.data?.renderableComponents?.[0]?.value?.url;
            if (url && url.startsWith('/reviews/')) {
                urls.push('https://www.flipkart.com' + url);
            }
        }
        return urls;
    } catch {
        return [];
    }
}

// Fallback: extract unique reviewIds in order (used only when permalink extraction fails)
function extractReviewIdsInOrder(html) {
    const ids = [];
    const seen = new Set();
    for (const m of html.matchAll(/"reviewId":"([^"]+)"/g)) {
        if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
    }
    return ids;
}

app.post('/expand-url', async (req, res) => {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'URL is required' });
    const expandedUrl = await expandUrl(url);
    res.json({ expandedUrl });
});

app.post('/find-reviewer', async (req, res) => {
    let { url, name, page = 1 } = req.body;
    // `fatal` marks a rejection that re-requesting cannot fix, so the client
    // aborts immediately instead of retrying and blaming Flipkart for blocking.
    if (!url || !name) return res.status(400).json({ error: 'URL and Name are required', fatal: true });

    page = Math.max(1, parseInt(page, 10) || 1);

    try {
        const expandedUrl = await expandUrl(url);
        const baseUrl = getReviewsBaseUrl(expandedUrl);

        if (!baseUrl.includes('/product-reviews/')) {
            return res.status(400).json({
                error: `Could not resolve this to a Flipkart product page (got: ${baseUrl}). Use a link containing /p/, or open the short link in a browser and paste the full URL.`,
                fatal: true
            });
        }

        const pageUrl = buildPageUrl(baseUrl, page);
        console.log(`[Page ${page}] Fetching: ${pageUrl}`);

        let response;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                response = await axiosInstance.get(pageUrl);
                break;
            } catch (err) {
                if (err.response?.status === 403 && attempt < 3) {
                    console.log(`[Page ${page}] 403 on attempt ${attempt}, retrying in ${attempt * 2}s...`);
                    await new Promise(r => setTimeout(r, attempt * 2000));
                } else {
                    throw err;
                }
            }
        }
        const html = response.data;
        const $ = cheerio.load(html);
        const searchName = name.trim().toLowerCase().replace(/\s+/g, ' ');

        let foundReviewId = null;
        let foundReviewerName = null;

        // ── PRIMARY STRATEGY: index-based name → permalink mapping ──────────────
        //
        // Flipkart's page has two separate sections rendered in the SAME ORDER:
        //   1. SSR HTML  — reviewer names (in <div dir="auto"> elements)
        //   2. JSON state — review permalinks (/reviews/REF:RATING?reviewId=UUID)
        //
        // Matching by index gives the exact permalink for each reviewer.
        const names = extractNamesFromHtml($);
        const permalinks = extractReviewPermalinksInOrder(html);

        console.log(`[Page ${page}] Names: ${names.length}, Permalinks: ${permalinks.length}`);
        console.log(`[Page ${page}] Names list: ${JSON.stringify(names)}`);

        let foundPermalink = null;

        if (names.length > 0 && permalinks.length > 0 && names.length === permalinks.length) {
            for (let i = 0; i < names.length; i++) {
                if (names[i].toLowerCase().includes(searchName)) {
                    foundPermalink = permalinks[i];
                    foundReviewerName = names[i];
                    console.log(`[Page ${page}] MATCH: "${names[i]}" -> ${permalinks[i]}`);
                    break;
                }
            }
        }

        // ── FALLBACK: count mismatch — use reviewId-based URL ────────────────────
        if (!foundPermalink && names.length > 0) {
            const reviewIds = extractReviewIdsInOrder(html);
            if (names.length === reviewIds.length) {
                for (let i = 0; i < names.length; i++) {
                    if (names[i].toLowerCase().includes(searchName)) {
                        foundPermalink = buildReviewUrl(baseUrl, reviewIds[i]);
                        foundReviewerName = names[i];
                        console.log(`[Page ${page}] FALLBACK MATCH: "${names[i]}" -> reviewId=${reviewIds[i]}`);
                        break;
                    }
                }
            } else {
                // Can't build a precise URL — at least record the name was found
                for (const n of names) {
                    if (n.toLowerCase().includes(searchName)) {
                        foundReviewerName = n;
                        break;
                    }
                }
            }
        }

        // ── FALLBACK: raw text scan (if name-extraction pattern changed) ─────────
        if (!foundReviewerName) {
            $('div, p, span').each((i, el) => {
                if (foundReviewerName) return false;
                const raw = $(el).text().trim();
                const normalized = raw.replace(/\s+/g, ' ');
                if (normalized.length > 0 && normalized.length < 80 && normalized.toLowerCase().includes(searchName)) {
                    foundReviewerName = normalized;
                }
            });
        }

        // ── End-of-reviews detection ─────────────────────────────────────────────
        // A page that parses to zero reviewer names AND zero permalinks is past the
        // last page of reviews. Phrase-matching ("no reviews", "end of results") was
        // unreliable — Flipkart renders empty review widgets without any such text.
        const hasReviews = names.length > 0 || permalinks.length > 0;
        const isEndPage = !hasReviews;

        const nameFoundOnPage = !!foundReviewerName;
        const reviewUrl = foundPermalink || (nameFoundOnPage ? pageUrl : null);

        console.log(`[Page ${page}] found=${!!foundPermalink}, nameOnPage=${nameFoundOnPage}, end=${isEndPage}`);

        res.json({
            found: !!foundPermalink,
            nameFoundOnPage,
            reviewUrl,
            reviewerName: foundReviewerName,
            currentPage: page,
            endOfReviews: isEndPage,
            hasReviews,
            permalinkCount: permalinks.length,
            nameCount: names.length,
        });

    } catch (error) {
        console.error(`[Page ${page}] Error:`, error.message);
        const statusCode = error.response?.status;
        const msg = statusCode === 429
            ? 'Flipkart rate-limited the request. Please wait a moment and try again.'
            : 'Request failed. Flipkart may have blocked the request. Please try again.';
        // `blocked` lets the client tell throttling apart from a genuinely empty page —
        // both yield zero reviews, but only one means "end of reviews".
        res.status(500).json({
            error: msg,
            blocked: statusCode === 403 || statusCode === 429,
            statusCode,
            currentPage: page,
        });
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});
