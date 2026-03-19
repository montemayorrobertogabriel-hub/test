import js from "@eslint/js";
import security from "eslint-plugin-security";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import globals from "globals";

export default [
  js.configs.recommended,

  {
    files: ["**/*.js", "**/*.ts"],

    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.jest
      }
    },

    plugins: {
      security,
      "@typescript-eslint": tsPlugin
    },

    rules: {
      // ─────────────────────────────────────
      // SECURITY RULES (SAST)
      // ─────────────────────────────────────
      "security/detect-buffer-noassert": "error",
      "security/detect-child-process": "error",
      "security/detect-eval-with-expression": "error",
      "security/detect-non-literal-fs-filename": "error",
      "security/detect-non-literal-regexp": "error",
      "security/detect-possible-timing-attacks": "error",
      "security/detect-pseudoRandomBytes": "error",
      "security/detect-unsafe-regex": "error",

      // warnings
      "security/detect-non-literal-require": "warn",
      "security/detect-object-injection": "warn",

      // ─────────────────────────────────────
      // TYPESCRIPT RULES
      // ─────────────────────────────────────
      "no-unused-vars": "off",   // remove line -  base rule for production and for deployment
      "@typescript-eslint/no-unused-vars": [
        "warn", // change to error for production
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_"
        }
      ],
      // ─────────────────────────────────────
      // GENERAL CODE QUALITY
      // ─────────────────────────────────────
      "no-console": "warn", // change to error for production
      "prefer-const": "error",
      "no-var": "error"
    }
  },

  {
    files: ["**/*.test.ts", "**/*.spec.ts"],
    languageOptions: {
      globals: {
        ...globals.jest
      }
    }
  },

  {
    ignores: [
      "node_modules/",
      "cdk.out/",
      "dist/",
      "*.min.js"
    ]
  }
];