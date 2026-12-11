# Vendored browser dependencies

These files are generated or copied at development time. The studio serves them
as plain ES modules; nothing is fetched at runtime and no package manager is
needed to run the app.

| File | Version | License | Source |
|---|---|---|---|
| `codemirror.js` | CodeMirror 6 (`@codemirror/view` 6.44.3, `state` 6.7.6, `language` 6.13.1, `commands` 6.11.2, `lang-xml` 6.1.0, `@lezer/highlight` 1.2.5) | MIT | [`codemirror`](https://codemirror.net/) |
| `purify.js` | DOMPurify 3.5.1 | Apache-2.0 OR MPL-2.0 | [`dompurify`](https://github.com/cure53/DOMPurify) |

`codemirror.js` is a single-file ESM bundle built by `tools/editor/build.mjs`.
To rebuild after upgrading:

```bash
npm install --prefix tools/editor
npm run --prefix tools/editor build
```

`purify.js` is the unmodified `dist/purify.es.mjs` from the `dompurify@3.5.1`
package; copy it over when upgrading and keep its license banner.
