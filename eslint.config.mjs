// One ESLint config for every workspace (apps/*, packages/*).
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/out/**", "**/dist/**", "**/release/**", "**/.astro/**", "pro/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    // Build and CI scripts run in Node.
    files: ["**/scripts/**/*.{js,mjs}"],
    languageOptions: { globals: globals.node },
  },
);
