import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // Build output and npm's folder are not source.
    ignores: ["dist/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    rules: {
      // The room key lives in this page: never build DOM from strings.
      "no-restricted-properties": [
        "error",
        { property: "innerHTML", message: "never use innerHTML — use textContent and createElement" },
        { property: "outerHTML", message: "never use outerHTML — use textContent and createElement" },
        { property: "insertAdjacentHTML", message: "never use insertAdjacentHTML — use createElement" },
      ],
      "no-restricted-globals": [
        "error",
        { name: "eval", message: "never use eval" },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name='Function']",
          message: "never use new Function",
        },
      ],
    },
  },
  {
    // The room key lives in this page: no console output anywhere in the app sources.
    files: ["src/**/*.ts"],
    rules: {
      "no-console": "error",
    },
  },
  {
    files: ["build.mjs", "order.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        URL: "readonly",
      },
    },
  },
  {
    // Playwright e2e files (P1-13): Node globals, outside src/ so tsc/vitest ignore them.
    files: ["e2e/**/*.ts", "playwright.config.ts", "playwright.browsers.config.ts"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        Buffer: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        fetch: "readonly",
      },
    },
  },
  {
    // A test is faster than a person: Back before an open layer has its entry in the history leaves the page.
    files: ["e2e/**/*.spec.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='goBack'], CallExpression[callee.object.name='history'][callee.property.name=/^(go|back)$/]",
          message: "use back(page, n) or backOverLayers(page, n) of e2e/helpers.ts, which wait for the entries of the n open layers",
        },
      ],
    },
  },
);
