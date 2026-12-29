/**
 * The one scenario a capture shows, kept apart from the harness because the page itself imports it: the harness drives a
 * browser and reads files, and none of that belongs in the bundle a capture renders. Written out as a type the harness and
 * the page both read.
 */
export interface Scenario { viewport: { width: number; height: number }; locale: 'zh' | 'en'; theme: 'light' | 'dark' }

/** The one scenario every capture shows: the Source settings page, English, light, at 1440×900, in its default state. */
export const SCENARIO: Scenario = { viewport: { width: 1440, height: 900 }, locale: 'en', theme: 'light' }
