import { z } from 'zod';

import { DEFAULT_OPTIONS } from './defaultOptions.js';

import type {
  DeclarativeScriptStep,
  LaunchOptions,
  ScriptStep,
  TestScript,
} from './types.js';

const text = z
  .string()
  .min(1)
  .max(512)
  .refine(
    value =>
      Boolean(value.trim()) &&
      [...value].every(character => character > '\x1f' && character !== '\x7f'),
  );
const selector = text.refine(
  value => !value.includes('>>'),
  'Each interaction requires a single CSS selector',
);
const url = text.refine(value => {
  try {
    const parsed = new URL(value);
    return (
      ['http:', 'https:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}, 'Script navigation requires an HTTP or HTTPS URL without credentials');

export const DeclarativeScriptStepsSchema: z.ZodType<DeclarativeScriptStep[]> =
  z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('navigate'), url }),
        z.strictObject({ type: z.literal('click'), selector }),
        z.strictObject({ type: z.literal('wait'), selector }),
      ]),
    )
    .max(10);

/** Determines whether a job needs the measured scenario execution path. */
export function hasManagedScenario(
  options: Pick<LaunchOptions, 'repeatView' | 'scriptSteps'>,
): boolean {
  return Boolean(options.repeatView || options.scriptSteps?.length);
}

/** Bounds the action budget for all views, including step snapshots. */
export function managedScenarioTimeout(
  options: Pick<
    LaunchOptions,
    'timeout' | 'scriptTimeout' | 'repeatView' | 'scriptSteps'
  >,
): number {
  const timeout = options.timeout ?? DEFAULT_OPTIONS.timeout;
  const views = options.repeatView ? 2 : 1;
  const steps = views * (1 + (options.scriptSteps?.length ?? 0));
  return Math.min(
    600_000,
    options.scriptTimeout ?? Infinity,
    steps * (timeout + 5_000) + (options.repeatView ? timeout : 0),
  );
}

/** Compiles validated browser actions into the existing measured script runner. */
export function managedScenario(options: LaunchOptions): TestScript {
  const actions = DeclarativeScriptStepsSchema.parse(options.scriptSteps ?? []);
  const steps: ScriptStep[] = [
    {
      name: 'Open website',
      kind: 'navigation',
      run: async ({ page, url: target }) => {
        await page.goto(target, { waitUntil: 'networkidle' });
      },
    },
  ];
  for (const [index, action] of actions.entries()) {
    const stepNumber = index + 1;
    if (action.type === 'navigate') {
      steps.push({
        name: `Navigate (${stepNumber})`,
        kind: 'navigation',
        run: async ({ page }) => {
          await page.goto(action.url, { waitUntil: 'networkidle' });
        },
      });
      continue;
    }
    steps.push({
      name: `${action.type === 'click' ? 'Click' : 'Wait'} (${stepNumber})`,
      kind: 'interaction',
      run: async ({ page }) => {
        const locator = page.locator(`css=${action.selector}`);
        if (action.type === 'click') await locator.click();
        else await locator.waitFor({ state: 'visible' });
      },
    });
  }
  return {
    name: options.repeatView ? 'First and repeat views' : 'Scripted journey',
    steps: options.repeatView
      ? ['First view', 'Repeat view'].flatMap(view =>
          steps.map(step => ({ ...step, name: `${view} · ${step.name}` })),
        )
      : steps,
  };
}
