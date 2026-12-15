'use strict';

const DOCS_FORM_PATH_REGEX = /^(\/forms\/(?:u\/\d+\/)?d\/(?:e\/)?[A-Za-z0-9_-]+)(?:\/(?:viewform|formResponse|preview|edit))?\/?$/;
const SHORT_FORM_PATH_REGEX = /^\/[A-Za-z0-9_-]{4,}\/?$/;
const REQUEST_TIMEOUT_MS = 12000;
const MAX_REDIRECT_HOPS = 5;

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'X-Resolved-Form-Url');
    res.setHeader('Cache-Control', 'no-store');
}

function parseGoogleFormUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        return null;
    }

    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
        return null;
    }

    if (parsed.hostname === 'docs.google.com') {
        const match = parsed.pathname.match(DOCS_FORM_PATH_REGEX);
        if (!match) return null;
        const normalizedPath = match[1].replace(/^\/forms\/u\/\d+\//, '/forms/');
        return {
            type: 'docs',
            viewUrl: `https://docs.google.com${normalizedPath}/viewform`
        };
    }

    if (parsed.hostname === 'forms.gle') {
        if (!SHORT_FORM_PATH_REGEX.test(parsed.pathname)) return null;
        return {
            type: 'short',
            shortUrl: `https://forms.gle${parsed.pathname.replace(/\/+$/, '')}`
        };
    }

    return null;
}

async function resolveShortFormUrl(shortUrl) {
    let currentUrl = shortUrl;

    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
        const response = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });

        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {
            const nextUrl = new URL(location, currentUrl).toString();
            const nextParsed = parseGoogleFormUrl(nextUrl);
            if (!nextParsed) {
                const host = new URL(nextUrl).hostname;
                if (host === 'accounts.google.com') {
                    const authErr = new Error('This Google Form requires sign-in.');
                    authErr.code = 'AUTH_REQUIRED';
                    throw authErr;
                }
                throw new Error('Redirect target is not a valid Google Forms URL.');
            }
            if (nextParsed.type === 'docs') {
                return nextParsed.viewUrl;
            }
            currentUrl = nextParsed.shortUrl;
            continue;
        }

        throw new Error(`Unable to resolve forms.gle link (HTTP ${response.status}).`);
    }

    throw new Error('Too many redirects while resolving forms.gle URL.');
}

async function fetchViewFormHtml(viewUrl) {
    let currentUrl = viewUrl;

    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
        const response = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8'
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });

        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {
            const nextUrl = new URL(location, currentUrl).toString();
            const nextHost = new URL(nextUrl).hostname;
            if (nextHost === 'accounts.google.com') {
                const authErr = new Error('This Google Form requires sign-in and is not publicly accessible.');
                authErr.code = 'AUTH_REQUIRED';
                throw authErr;
            }
            const nextParsed = parseGoogleFormUrl(nextUrl);
            if (!nextParsed || nextParsed.type !== 'docs') {
                throw new Error('Unexpected redirect outside Google Forms.');
            }
            currentUrl = nextParsed.viewUrl;
            continue;
        }

        if (!response.ok) {
            const err = new Error(`Google Forms returned HTTP ${response.status}.`);
            err.statusCode = response.status === 404 ? 404 : 502;
            throw err;
        }

        const html = await response.text();
        if (!html || html.trim().length < 100) {
            throw new Error('Received empty response from Google Forms.');
        }

        return { html, resolvedViewUrl: currentUrl };
    }

    throw new Error('Too many redirects while fetching Google Form.');
}

async function handler(req, res) {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
    }

    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify({ error: 'Method not allowed. Use GET.' }));
    }

    const rawUrl = req.query?.url ?? new URL(req.url || '/', 'http://localhost').searchParams.get('url');
    const parsed = parseGoogleFormUrl(rawUrl);

    if (!parsed) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify({
            error: 'Invalid Google Forms URL. Supported: docs.google.com/forms (/viewform, /preview, /edit) and forms.gle links.'
        }));
    }

    try {
        const viewUrl = parsed.type === 'short'
            ? await resolveShortFormUrl(parsed.shortUrl)
            : parsed.viewUrl;

        const { html, resolvedViewUrl } = await fetchViewFormHtml(viewUrl);

        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Resolved-Form-Url', resolvedViewUrl);
        return res.end(html);
    } catch (err) {
        if (err && err.code === 'AUTH_REQUIRED') {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            return res.end(JSON.stringify({ error: err.message, code: 'AUTH_REQUIRED' }));
        }

        res.statusCode = err?.statusCode || 502;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify({
            error: err?.message || 'Failed to fetch Google Form HTML.'
        }));
    }
}

module.exports = handler;
module.exports.parseGoogleFormUrl = parseGoogleFormUrl;
module.exports.resolveShortFormUrl = resolveShortFormUrl;
module.exports.fetchViewFormHtml = fetchViewFormHtml;
