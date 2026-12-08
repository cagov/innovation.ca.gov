import esbuild from 'esbuild';
import { transform as lcssTransform } from 'lightningcss';
import * as sass from 'sass';
import chalk from 'chalk';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pluginRss from '@11ty/eleventy-plugin-rss';
import eleventyNavigationPlugin from '@11ty/eleventy-navigation';

/**
 * Log an output from a build process in the 11ty style.
 * @param {string} srcPath The source of the build process.
 * @param {string} distPath The output of the build process.
 * @param {string} assetType The type of build: CSS, JS, etc.
 * @returns {void}
 */
const buildLog = (srcPath, distPath, assetType) => {
  const projectLabel = chalk.blue('[innovation.ca.gov]');
  const distLabel = `Writing ./${distPath}`;
  const srcLabel = chalk.gray(`from ./${srcPath} (${assetType})`);

  console.log(`${projectLabel} ${distLabel} ${srcLabel}`);
};

/**
 * Compile Sass, then minify with lightningcss.
 * @returns {Promise<void>}
 */
const buildCSS = async () => {
  const srcPath = 'src/css/index.scss';
  const distPath = '_site_dist/index.css';

  const compiled = sass.compile(srcPath, {
    quietDeps: true,
    silenceDeprecations: ['import'],
  });

  // @cagov/ds-feature-card ships an invalid declaration, `min-width: calc(30% - var(0px))`,
  // which browsers ignore but lightningcss rejects. Drop it to match browser behavior.
  const css = compiled.css.replace(/^\s*min-width: calc\(30% - var\(0px\)\);$/m, '');

  const { code } = lcssTransform({
    filename: distPath,
    code: Buffer.from(css),
    minify: true,
  });

  buildLog(srcPath, distPath, 'CSS');

  await fs.promises.mkdir('_site_dist', { recursive: true });
  await fs.promises.writeFile(distPath, code);
};

/**
 * Build and bundle JavaScript.
 * @returns {Promise<void>}
 */
const buildJS = async () => {
  const srcPath = 'src/js/index.js';
  const distPath = '_site_dist/built.js';

  buildLog(srcPath, distPath, 'JavaScript');

  await esbuild.build({
    entryPoints: [srcPath],
    bundle: true,
    minify: true,
    outfile: distPath,
  });
};

/**
 * Hosts that count as our own. Links to these stay in the same tab and get no
 * external marker, even when they are written as absolute URLs.
 */
const internalHosts = new Set([
  'innovation.ca.gov',
  'www.innovation.ca.gov',
  // The hub shares this site's header navigation and is treated as an
  // extension of it, so it stays in the same tab. Note that this does not
  // extend to our other sibling sites: engaged.ca.gov and the rest of the
  // ca.gov family are genuinely off-site and do get marked.
  'hub.innovation.ca.gov',
  // WordPress authoring domains. Anything still pointing here is one of our own
  // pages whose URL hasn't been rewritten yet, not an off-site destination.
  'live-digital-ca-gov.pantheonsite.io',
  'test-digital-ca-gov.pantheonsite.io',
]);

/** Anchors can't nest, so a lazy match to the first `</a>` is unambiguous. */
const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const hrefPattern = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
/** Anchors inside these are code samples or script data, not real links. */
const literalBlockPattern = /<(script|style|pre|textarea|code)\b[\s\S]*?<\/\1\s*>/gi;

/**
 * Does this href leave the site?
 * Resolving against our own origin means relative paths, fragments and
 * `mailto:`/`tel:` links all fall out as "not external" without special cases.
 * @param {string} href The raw href attribute value.
 * @returns {boolean}
 */
const isExternalHref = (href) => {
  let url;
  try {
    url = new URL(href, 'https://innovation.ca.gov');
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return !internalHosts.has(url.hostname.toLowerCase());
};

/**
 * Open every off-site link in a new tab and mark it as leaving the site.
 *
 * This runs over built HTML rather than the templates so that WordPress-authored
 * pages — which we don't hand-edit — are covered by the same rule as the rest of
 * the site.
 * @param {string} content A built HTML document.
 * @returns {string}
 */
const markExternalLinks = (content) => {
  // Park code samples and scripts so their markup isn't treated as links.
  const parked = [];
  const withoutLiterals = content.replace(literalBlockPattern, (block) => {
    parked.push(block);
    return `\u0000ext${parked.length - 1}\u0000`;
  });

  const marked = withoutLiterals.replace(anchorPattern, (anchor, attrs, inner) => {
    const href = hrefPattern.exec(attrs);
    if (!href) return anchor;
    if (!isExternalHref((href[1] ?? href[2] ?? '').trim())) return anchor;

    // Leave hand-authored links alone: if the markup already says where the
    // link opens or already carries a marker, the author decided on purpose.
    if (/\starget\s*=/i.test(attrs)) return anchor;
    if (inner.includes('external-link-icon') || inner.includes('opens in new window')) return anchor;

    // Icon- and image-only links (social media, the ca.gov seal) label
    // themselves with an .sr-only span. A second glyph jammed against the logo
    // just looks broken, so they get the new-tab hint without the marker.
    const marker = /<(?:svg|img)\b/i.test(inner)
      ? ''
      : '<span class="external-link-icon" aria-hidden="true"></span>';

    return `<a${attrs} target="_blank" rel="noopener noreferrer">${inner}${marker}` +
      '<span class="sr-only"> (opens in new window)</span></a>';
  });

  return marked.replace(/\u0000ext(\d+)\u0000/g, (_, i) => parked[Number(i)]);
};

/**
 * Directories written by the wordpress-to-github sync. Anyone who can publish
 * a WordPress post or page body controls the bytes in these files, so they are
 * treated as content, never as code: no template engine runs over them and
 * their front matter cannot reach the build.
 */
const syncedContentDirs = [
  "pages/wordpress-pages/",
  "pages/blog/posts/wordpress-posts/",
];

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Is this input path a file written by the WordPress sync?
 * @param {string|undefined} filePath An absolute or project-relative path.
 * @returns {boolean}
 */
const isSyncedContent = (filePath) => {
  if (!filePath) return false;
  // Resolved against this file's directory rather than the working directory,
  // so that the check cannot quietly fail open if the build is run from
  // somewhere other than the project root.
  const relative = path
    .relative(projectRoot, path.resolve(projectRoot, filePath))
    .split(path.sep)
    .join("/");
  return syncedContentDirs.some((dir) => relative.startsWith(dir));
};

/**
 * Eleventy data keys that steer the build rather than describe the page.
 * Synced content must not be able to set any of them.
 */
const eleventyReservedDataKeys = [
  "templateEngineOverride",
  "permalink",
  "layout",
  "pagination",
  "eleventyComputed",
  "eleventyImport",
  "eleventyDataSchema",
  "eleventyExcludeFromCollections",
  "dynamicPermalink",
];

/**
 * TEMPORARY. Remove the flip-card list from a synced body, matching <ul> and
 * </ul> in pairs so that a nested list cannot end the match early. Deleted
 * along with the preprocessor that calls it once the markup is gone from
 * WordPress.
 * @param {string} content
 * @returns {string}
 */
const stripFlipCardList = (content) => {
  const opener = '<ul class="cagov-flip-cards">';
  let start = content.indexOf(opener);

  while (start !== -1) {
    const tag = /<\/?ul\b[^>]*>/gi;
    tag.lastIndex = start;
    let depth = 0;
    let end = -1;
    let match;

    while ((match = tag.exec(content)) !== null) {
      depth += match[0].startsWith("</") ? -1 : 1;
      if (depth === 0) {
        end = match.index + match[0].length;
        break;
      }
    }

    // Unbalanced markup: leave it alone rather than cutting at a guess.
    if (end === -1) return content;

    content = content.slice(0, start) + content.slice(end);
    start = content.indexOf(opener);
  }

  return content;
};

let firstBuild = true;

export default function (eleventyConfig) {
  const wordpressImagePath = "img/wordpress";

  eleventyConfig.addPlugin(pluginRss);
  eleventyConfig.addPlugin(eleventyNavigationPlugin);

  // Front matter is parsed before any template engine runs, so disabling the
  // html engine is not enough on its own: a synced body that opened with a
  // `---` fence could still set build-controlling keys such as permalink,
  // pagination or templateEngineOverride, and gray-matter's `---js` fence is
  // evaluated with eval(). Ignore front matter data coming from synced
  // content, and never run the JavaScript front matter engines anywhere.
  const parseYamlFrontMatter = eleventyConfig.frontMatterParsingOptions.engines.yaml;
  const ignoreFrontMatter = () => ({});

  eleventyConfig.setFrontMatterParsingOptions({
    engines: {
      yaml: (str, options) =>
        isSyncedContent(options?.filePath) ? {} : parseYamlFrontMatter(str, options),
      json: (str, options) =>
        isSyncedContent(options?.filePath) ? {} : JSON.parse(str),
      javascript: ignoreFrontMatter,
      jsLegacy: ignoreFrontMatter,
    },
  });

  // Each synced .html has a same-basename .json sidecar, also written by the
  // sync, and Eleventy loads it as template data for that page. Data keys are
  // build control: `templateEngineOverride` in particular is honoured even when
  // htmlTemplateEngine is false, which would hand synced content a Nunjucks
  // engine again. Keep the sidecar to the descriptive fields the templates
  // actually read and drop anything Eleventy treats as configuration.
  eleventyConfig.addDataExtension("json", (contents, filePath) => {
    const parsed = JSON.parse(contents);

    if (!isSyncedContent(filePath) || parsed === null || typeof parsed !== "object") {
      return parsed;
    }

    for (const key of eleventyReservedDataKeys) {
      delete parsed[key];
    }

    return parsed;
  });

  // htmlTemplateEngine only makes .html inert. The sync writes .html and .json
  // and nothing else, so refuse to build any other template format from these
  // directories rather than leaving .njk and .11ty.js live there.
  for (const dir of syncedContentDirs) {
    for (const format of ["njk", "11ty.js", "md"]) {
      eleventyConfig.ignores.add(`${dir}**/*.${format}`);
    }
  }

  // Temporary. The flip-card markup is still in the WordPress page body for
  // /who-we-are/meet-the-team/, and synced content is no longer evaluated as a
  // template, so it would now render as literal text. Strip it until the block
  // has been deleted in WordPress and the sync has committed the shorter body,
  // then delete this preprocessor. The cards themselves are rendered from
  // pages/_includes/meet-the-team.njk.
  eleventyConfig.addPreprocessor("strip-legacy-team-cards", "html", (data, content) => {
    if (!isSyncedContent(data?.page?.inputPath)) return;
    if (!content.includes('<ul class="cagov-flip-cards">')) return;
    return stripFlipCardList(content);
  });

  eleventyConfig.on('eleventy.before', async ({ runMode }) => {
    // Only build all of the bundle files during first run, not on every change.
    if (firstBuild || runMode !== 'serve') {
      await buildCSS();
      await buildJS();
      firstBuild = false;
    }
  });

  eleventyConfig.on('eleventy.beforeWatch', async (changedFiles) => {
    // During development changes, only reload the bundles that need reloading.
    if (changedFiles.some((file) => file.includes('src/css/'))) {
      await buildCSS();
    }
    if (changedFiles.some((file) => file.includes('src/js/'))) {
      await buildJS();
    }
  });

  eleventyConfig.addWatchTarget('src/css/');
  eleventyConfig.addWatchTarget('src/js/');

  eleventyConfig.addPassthroughCopy({ "wordpress/media": wordpressImagePath });
  eleventyConfig.addPassthroughCopy({ "src/img": "img" });
  // Browsers, crawlers, and link unfurlers request /favicon.ico at the site
  // root on their own, whatever the markup says, so serve a copy there too.
  eleventyConfig.addPassthroughCopy({ "src/img/favicon.ico": "favicon.ico" });
  eleventyConfig.addPassthroughCopy({ "src/pdf": "pdf" });
  eleventyConfig.addPassthroughCopy({ "src/css/fonts": "fonts" });

  eleventyConfig.addTransform("modify-html", function (content) {
    if (this.page.outputPath.endsWith(".html")) {
      // Remove WP auto-lazy images for the homepage banner.
      if (content.includes("<img loading=\"lazy\" class=\"cagov-featured-image\"")) {
        content = content.replace(
          "<img loading=\"lazy\" class=\"cagov-featured-image\"",
          "<img class=\"cagov-featured-image\""
        );
      }
      // Replace Wordpress media paths with correct 11ty output path.
      const regexPattern = `http[^"']+?pantheonsite\\.io/wp-content/uploads/`;
      content = content.replace(new RegExp(regexPattern, 'g'), `/${wordpressImagePath}/`);

      // Point post permalinks back at this site. WordPress excerpts carry
      // "read more" links written against the authoring domain and dated
      // permalink structure (/2026/10/13/some-post/); ours are flat under
      // /blog/posts/. Left alone these quietly send readers to the staging site.
      content = content.replace(
        /https?:\/\/[^"']*?pantheonsite\.io\/\d{4}\/\d{2}\/\d{2}\/([^"'\/]+)\/?/g,
        '/blog/posts/$1/'
      );

      // Send off-site links to a new tab and mark them as leaving the site.
      // Done here, on built HTML, so WordPress-authored pages are covered too.
      content = markExternalLinks(content);
    }

    return content;
  });

  eleventyConfig.addCollection("dateSort", function (collections) {
    return collections.getFilteredByTag("news")
      .sort(function (a, b) {
        return new Date(a.data.publishdate) - new Date(b.data.publishdate);
      })
      .reverse();
  });

  eleventyConfig.addFilter("dateformat", function (dateString) {
    const d = new Date(dateString);
    return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
  });

  eleventyConfig.addFilter("dateyear", function (dateString) {
    const d = new Date(dateString);
    return d.getFullYear();
  });

  eleventyConfig.addFilter("fixEntities", function (str) {
    // convert specific entities which wordpress is providing incorrectly to specific UTF-8 chars
    const map = {
      "&#2d;": "-",
      "&#x2d;": "-",
      "'s": "’s",
      "'t": "’t",
      "'n": "’n",
      "&#x27;": "’",
      "&#8217;": "’",
      "&#33;": "!",
      "&#63;": "?",
      "&#44;": ",",
      "&#35;": "#",
      "&#36;": "$",
      "&#38;": "&",
      "&#40;": "(",
      "&#41;": ")",
    };
    for (const key in map) {
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        str = str.replace(new RegExp(key, 'g'), map[key]);
      }
    }
    return str;
  });


  eleventyConfig.addFilter('includes', (items, value) => {
    return (items || []).includes(value);
  });

  eleventyConfig.addFilter("repairMetaImage", (url) => {
    return url.replace("https://live-digital-ca-gov.pantheonsite.io/wp-content/uploads/", "https://innovation.ca.gov/img/wordpress/");
  });

  eleventyConfig.addFilter("changeDomain", function (url, domain) {
    try {
      let host = config.build.canonical_url.split("//"); // TEMP Cheat to get https
      let changedUrl = url;
      // There are multiple strings that we may need to replace because of how we merge and work with data. Use them.
      config.build.replace_urls.map((item) => {
        changedUrl = changedUrl.replace(item, host[0] + "//" + domain);
      });
      changedUrl = changedUrl.replace('test-digital-ca-gov.pantheonsite.io', host[0] + "//" + 'development.digital.ca.gov');
      return changedUrl;
    } catch {
      return url;
    }
  });

  eleventyConfig.on("eleventy.after", async ({ results }) => {
    // Generate map of all HTML files for tests.
    const files = results.map((r) => {
      // Eleventy 3 also includes the template source as `rawInput`; drop it along with `content`.
      const { content, rawInput, ...paths } = r;
      return paths;
    });

    const htmlFiles = files.filter((p) => p?.outputPath?.endsWith(".html"))
          .filter((p) => !p?.outputPath?.includes("par-statistics"));

    // Add modification dates from sidecar JSON files.
    const htmlFilesWithDates = htmlFiles.map((entry) => {
      const sidecarPath = entry.inputPath.replace(/\.html$/, '.json');
      let modified = null;
      try {
        if (fs.existsSync(sidecarPath)) {
          const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
          if (sidecar?.data?.modified_gmt) {
            modified = sidecar.data.modified_gmt;
          }
        }
      } catch {
        // If sidecar can't be read, leave modified as null.
      }
      return { ...entry, modified };
    });

    const htmlFileJson = JSON.stringify(htmlFilesWithDates, null, 2);

    fs.writeFileSync("./_site_dist/allFiles.json", htmlFileJson, "utf8");
  });

  return {
    // Synced WordPress bodies are .html files inside the input directory, so
    // running a template engine over .html would compile semi-trusted content
    // as code. Nunjucks is not a sandbox: it reaches JavaScript constructors,
    // and its include/import tags read any file under the checkout. Layouts in
    // pages/_includes stay Nunjucks; only content files are inert.
    htmlTemplateEngine: false,
    markdownTemplateEngine: "md",
    templateFormats: ["html", "njk", "11ty.js", "md"],
    dir: {
      input: "pages",
      output: "_site",
    },
  };
};
