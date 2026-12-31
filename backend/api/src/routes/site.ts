/**
 * Public, server-rendered marketing surface (behind the web domain via the reverse proxy):
 *   /blog, /blog/:slug, /legal/:slug, /about, /contact, /how-it-works, /industries, /enterprise, /developers (+ /developers/api), /features (+ /features/:slug), /get-started,
 *   /growth, /policies, /status (+ /status.json), /sitemap.xml, /feed.xml, /robots.txt, /llms.txt, /llms-full.txt
 * plus the JSON blog API under /api/blog for the apps.
 */
import { Router } from 'express';
import { z } from 'zod';
import { validate, wrap } from '../lib/http';
import { rateLimit } from '../middleware/rateLimit';
import { listPosts, listTags, renderPost, bumpPostViews, getPost } from '../services/blog';
import { listPages, getPage } from '../services/cms';
import { renderMarkdown, escapeHtml } from '../services/markdown';
import { getDb } from '../db';
import { applyDynamicLinks, sitemapXml, robotsTxt, recordReferrer, bumpPageview } from '../services/seo';
import { getSeoSettings } from '../services/settings';
import { blogIndexPage, blogPostPage, legalPage, rssXml, llmsTxt } from '../site/render';
import { howItWorksPage, industriesPage, enterprisePage, developersPage, getStartedPage, growthPage, policiesPage, statusPage, statusData, PRODUCT_PAGES } from '../site/pages';
import { apiReferencePage } from '../docs/reference';
import { featuresIndexPage, featurePage, langOf, FEATURE_PATHS } from '../site/features';

export const siteRouter = Router();
const publicLimit = rateLimit({ windowMs: 60_000, max: 240, keyPrefix: 'site' });

siteRouter.use((req, _res, next) => {
  // Inbound backlinks are discovered from the Referer header; page views are counted per path, never per person.
  if (req.method === 'GET' && !req.path.includes('.')) {
    try {
      recordReferrer(req.get('referer'), req.path);
      bumpPageview(req.path);
    } catch {
      /* analytics never break a page */
    }
  }
  next();
});

siteRouter.get('/blog', publicLimit, (req, res) => {
  const q = validate(z.object({ tag: z.string().max(60).optional(), q: z.string().max(100).optional(), page: z.coerce.number().int().min(1).default(1) }), req.query);
  const pageSize = 12;
  const { items, total } = listPosts({ tag: q.tag ?? null, q: q.q ?? null, page: q.page, pageSize });
  res.type('html').send(blogIndexPage(items, { tag: q.tag ?? null, q: q.q ?? null, tags: listTags(), total, page: q.page, pageSize }));
});
siteRouter.get('/blog/:slug', publicLimit, (req, res) => {
  const post = renderPost(String(req.params.slug));
  bumpPostViews(post.id);
  res.type('html').send(blogPostPage(post));
});
/**
 * The authorisation position, computed at request time from the e-money programme records.
 *
 * This is the one statement on the public site that must never be stale in either direction. Written into the prose
 * it goes wrong twice: it says "not authorised" on the day a licence lands, and — far worse — it keeps saying
 * "authorised" on the day one is withdrawn or suspended. So it is read from the records the page already claims to
 * mirror: `emoney_programmes`, where compliance records the issuer, the licence reference, the regulator and the
 * safeguarding institution per currency and jurisdiction, and where `status` is what actually governs whether real
 * money may move in that market.
 *
 * It fails towards caution. No records at all, or none live, produces the plain statement that no market is
 * authorised; a record missing its licence reference is shown as incomplete rather than quietly presented as proof.
 */
interface AuthorisationRow {
  currency: string;
  jurisdiction: string;
  issuer_model: string;
  issuer_name: string | null;
  licence_ref: string | null;
  regulator: string | null;
  safeguarding_bank: string | null;
  status: string;
}

/**
 * Read straight from the table rather than through `services/emoney`.
 *
 * Two reasons, one of which bit on the way in. Importing the e-money service here pulls its whole graph — risk,
 * tiers, the ledger hooks — into the site router, and that inverted the order in which `ledger.ts` and `risk.ts`
 * initialise, so the application stopped loading at all. And the page needs six columns, not the reserve position
 * and readiness that the service computes for every programme it returns.
 */
const authorisationRows = (): AuthorisationRow[] =>
  getDb()
    .prepare('SELECT currency, jurisdiction, issuer_model, issuer_name, licence_ref, regulator, safeguarding_bank, status FROM emoney_programmes ORDER BY jurisdiction, currency')
    .all() as AuthorisationRow[];

function authorisationNotice(): string {
  const programmes = authorisationRows();
  const live = programmes.filter((p) => p.status === 'live');
  const suspended = programmes.filter((p) => p.status === 'suspended');
  const sandbox = programmes.filter((p) => p.status === 'sandbox');

  if (!live.length) {
    const counts = [sandbox.length ? `${sandbox.length} in sandbox` : '', suspended.length ? `${suspended.length} suspended` : ''].filter(Boolean).join(', ');
    return `<div class="card" style="border-left:4px solid #b45309"><h2 style="margin-top:0">No market is authorised for real money yet</h2>
<p class="lead"><strong>BitriPay is not currently authorised to issue electronic money or transmit money in any market.</strong> Every balance in the application is a sandbox balance with no real-world value, no real customer funds are accepted, and nothing on this site is an offer of a regulated service.</p>
<p class="lead">This notice is generated from the platform's own programme records when you load the page${counts ? ` (${escapeHtml(counts)})` : ''}; it is not a sentence somebody remembered to write. It will be replaced by the authorised markets below as soon as a programme is recorded as live.</p></div>`;
  }

  const rows = live
    .map((p) => {
      const cell = (v: string | null | undefined) => (v && String(v).trim() ? escapeHtml(String(v)) : '<span class="pill muted">not recorded</span>');
      return `<tr><td>${escapeHtml(p.jurisdiction)} / ${escapeHtml(p.currency)}</td><td>${cell(p.issuer_name)}</td><td>${escapeHtml(
        p.issuer_model === 'own_authorisation' ? 'own authorisation' : p.issuer_model === 'partner_issuer' ? 'partner issuer' : p.issuer_model,
      )}</td><td>${cell(p.licence_ref)}</td><td>${cell(p.regulator)}</td><td>${cell(p.safeguarding_bank)}</td></tr>`;
    })
    .join('');
  const incomplete = live.filter((p) => !p.licence_ref || !p.regulator || !p.issuer_name);
  const others = [sandbox.length ? `${sandbox.length} market${sandbox.length === 1 ? '' : 's'} still in sandbox` : '', suspended.length ? `${suspended.length} suspended` : '']
    .filter(Boolean)
    .join(' and ');
  return `<div class="card"><h2 style="margin-top:0">Authorised markets</h2>
<p class="lead">Read from the platform's programme records when you loaded this page. Any market not listed here is not authorised, and its balances are sandbox balances with no real-world value${others ? ` (${escapeHtml(others)})` : ''}.</p>
<table><thead><tr><th>Jurisdiction / currency</th><th>Legal issuer</th><th>Model</th><th>Authorisation reference</th><th>Regulator</th><th>Safeguarding institution</th></tr></thead><tbody>${rows}</tbody></table>
${incomplete.length ? `<p class="lead"><strong>Incomplete records.</strong> ${incomplete.length} live programme${incomplete.length === 1 ? ' is' : 's are'} missing an issuer, authorisation reference or regulator above. Treat a missing value as unverified rather than as evidence.</p>` : ''}</div>`;
}

function pageHtml(slug: string) {
  const page = getPage(slug);
  const md = renderMarkdown(page.content);
  const html = applyDynamicLinks(md.html, { currentPath: `/legal/${page.slug}` }).html;
  // The regulatory page leads with the live position rather than with prose about it.
  return { slug: page.slug, title: page.title, html: page.slug === 'regulatory' ? `${authorisationNotice()}${html}` : html, updatedAt: page.updatedAt };
}
siteRouter.get('/legal/:slug', publicLimit, (req, res) => res.type('html').send(legalPage(pageHtml(String(req.params.slug)), 'legal')));
siteRouter.get('/about', publicLimit, (_req, res) => res.type('html').send(legalPage(pageHtml('about'), 'about')));
siteRouter.get('/contact', publicLimit, (_req, res) => res.type('html').send(legalPage(pageHtml('contact'), 'contact')));
// Product pages: every figure is read from the running platform at request time.
siteRouter.get('/how-it-works', publicLimit, (_req, res) => res.type('html').send(howItWorksPage()));
siteRouter.get('/industries', publicLimit, (_req, res) => res.type('html').send(industriesPage()));
siteRouter.get('/enterprise', publicLimit, (_req, res) => res.type('html').send(enterprisePage()));
siteRouter.get('/developers', publicLimit, (_req, res) => res.type('html').send(developersPage()));
// Features: the hub and one page per capability. Availability is computed per request from the live module state,
// so these pages are never cached into claiming something the platform would refuse.
siteRouter.get('/features', publicLimit, (req, res) =>
  res
    .setHeader('Cache-Control', 'no-store')
    .setHeader('Vary', 'Accept-Language')
    .type('html')
    .send(featuresIndexPage(langOf(req.query.lang))),
);
siteRouter.get('/features/:slug', publicLimit, (req, res, next) => {
  const html = featurePage(String(req.params.slug), langOf(req.query.lang));
  if (!html) return next();
  return res.setHeader('Cache-Control', 'no-store').setHeader('Vary', 'Accept-Language').type('html').send(html);
});
// The full API reference, readable: the same document served at /v1/openapi.json, rendered operation by operation.
siteRouter.get('/developers/api', publicLimit, (_req, res) => res.setHeader('Cache-Control', 'public, max-age=3600').type('html').send(apiReferencePage()));
siteRouter.get('/get-started', publicLimit, (_req, res) => res.type('html').send(getStartedPage()));
siteRouter.get('/growth', publicLimit, (_req, res) => res.type('html').send(growthPage()));
siteRouter.get('/policies', publicLimit, (_req, res) => res.type('html').send(policiesPage()));
siteRouter.get('/status', publicLimit, (_req, res) => res.setHeader('Cache-Control', 'no-store').type('html').send(statusPage()));
siteRouter.get('/status.json', publicLimit, (_req, res) => res.setHeader('Cache-Control', 'no-store').json(statusData()));

siteRouter.get('/sitemap.xml', (_req, res) => {
  const posts = listPosts({ pageSize: 100 }).items;
  const pages = listPages(true).filter((p) => !['about', 'contact', 'faq'].includes(p.slug));
  res
    .type('application/xml')
    .send(
      sitemapXml([
        { path: '/', changefreq: 'weekly', priority: 1 },
        { path: '/register', changefreq: 'monthly', priority: 0.8 },
        { path: '/about', changefreq: 'monthly', priority: 0.7 },
        ...PRODUCT_PAGES.map((p) => ({ path: p.path, changefreq: p.path === '/status' ? 'hourly' : 'monthly', priority: p.path === '/developers' || p.path === '/how-it-works' ? 0.8 : 0.6 })),
        ...FEATURE_PATHS().map((path) => ({ path, changefreq: 'monthly', priority: path === '/features' ? 0.8 : 0.7 })),
        { path: '/blog', changefreq: 'daily', priority: 0.9 },
        ...posts.map((p) => ({ path: p.url, lastmod: p.updatedAt, changefreq: 'weekly', priority: 0.8 })),
        ...pages.map((p) => ({ path: `/legal/${p.slug}`, lastmod: p.updatedAt, changefreq: 'yearly', priority: 0.3 })),
      ]),
    );
});
siteRouter.get('/feed.xml', (_req, res) => res.type('application/rss+xml').send(rssXml(listPosts({ pageSize: 20 }).items.map((p) => renderPost(p.id)))));
siteRouter.get('/robots.txt', (_req, res) => res.type('text/plain').send(robotsTxt()));
siteRouter.get('/llms.txt', (_req, res) => res.type('text/plain').send(llmsTxt(listPosts({ pageSize: 100 }).items)));
siteRouter.get('/llms-full.txt', (_req, res) => {
  const items = listPosts({ pageSize: 50 }).items;
  res.type('text/plain').send(
    llmsTxt(
      items,
      true,
      items.map((p) => renderPost(p.id)),
    ),
  );
});
/** IndexNow key file. */
siteRouter.get('/:key.txt', (req, res, next) => {
  const key = getSeoSettings().indexNowKey;
  if (key && String(req.params.key) === key) return res.type('text/plain').send(key);
  next();
});

// ---- JSON API for the apps
export const blogApiRouter = Router();
blogApiRouter.get('/', (req, res) => {
  const q = validate(
    z.object({ tag: z.string().max(60).optional(), q: z.string().max(100).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(12) }),
    req.query,
  );
  res.json({ ...listPosts({ tag: q.tag ?? null, q: q.q ?? null, page: q.page, pageSize: q.pageSize }), tags: listTags() });
});
blogApiRouter.get(
  '/:slug',
  wrap(async (req, res) => {
    const post = renderPost(String(req.params.slug));
    bumpPostViews(post.id);
    res.json({ post });
  }),
);
export { getPost };
