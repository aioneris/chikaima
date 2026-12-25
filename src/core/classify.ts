export interface CommandRules {
  test: RegExp[];
  build: RegExp[];
}

export function compileRules(test: string[], build: string[]): CommandRules {
  const compile = (patterns: string[]) =>
    patterns.flatMap((pattern) => {
      try {
        return [new RegExp(pattern)];
      } catch {
        return []; // An invalid pattern in settings must not stop recording.
      }
    });
  return { test: compile(test), build: compile(build) };
}

export const DEFAULT_TEST_PATTERNS = [
  "\\b(npm|pnpm|yarn|bun)( run)? test\\b",
  "\\b(vitest|jest|pytest|phpunit|pest|rspec|playwright test)\\b",
  "\\b(go|cargo|dotnet|swift|mvn|gradle|gradlew|php artisan) test\\b",
  "\\bnode\\b.* --test\\b",
];
export const DEFAULT_BUILD_PATTERNS = [
  "\\b(npm|pnpm|yarn|bun) run (build|compile|typecheck|check-types|lint)\\b",
  "\\b(tsc|eslint)\\b",
  "\\b(go|cargo|dotnet|swift|gradle|gradlew) build\\b",
  "\\bcargo (check|clippy)\\b",
];

export function classifyCommand(command: string, rules: CommandRules): "test" | "build" | null {
  if (rules.test.some((rule) => rule.test(command))) return "test";
  if (rules.build.some((rule) => rule.test(command))) return "build";
  return null;
}

/**
 * Whether a shell command's exit status says anything about the test or build inside it.
 * `npm test | tail` succeeds even when the tests fail, so that outcome is unknown (null).
 */
export function outcomeOf(command: string, succeeded: boolean | null): boolean | null {
  if (succeeded === null) return null;
  const body = command.trim().replace(/\d?>&\d/g, "").replace(/^cd\s+[^&|;\n]+&&\s*/, "");
  if (succeeded) return /[|;\n]|(^|[^&])&([^&]|$)/.test(body) ? null : true;
  return /[|;\n&]/.test(body) ? null : false;
}
