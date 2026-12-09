/**
 * The palette for surfaces that render independently of the active theme:
 * the standalone setup wizard and published workspace-template pages. Those
 * pages must look the same whichever theme a visitor or administrator has
 * selected, so they deliberately use Blank's tokens. Import this module
 * instead of `~/theme/blank/theme` so the dependency is explicit and lives in
 * one place.
 */
import blankTheme from '../blank/theme';
import type { ThemeDefinition } from './types';

export const NEUTRAL_THEME: ThemeDefinition = blankTheme;

/** Light and dark page surfaces of the neutral palette. */
export const NEUTRAL_SURFACES = {
    light: blankTheme.colors.surface,
    dark: blankTheme.colors.dark?.surface ?? blankTheme.colors.surface,
} as const;
