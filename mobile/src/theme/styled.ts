import { StyleSheet } from 'react-native';
import { theme, Theme, useAppAppearance } from './index';

// Helper to create themed styles
export const createStyles = <T extends StyleSheet.NamedStyles<T>>(
  styles: (t: Theme) => T
) => StyleSheet.create(styles(theme));

type Palette = ReturnType<typeof useAppAppearance>['palette'];

/** The sheets one `useStyles` hook has built, by palette. Declare one beside each hook. */
export type StyleSheets = WeakMap<Palette, unknown>;

/**
 * createStyles for a `useStyles` hook that reads the palette: the sheet is built once per palette, not on every render
 * of every component that calls the hook, and keeps its identity until the palette changes.
 */
export function createPaletteStyles<T extends StyleSheet.NamedStyles<T>>(
  sheets: StyleSheets,
  palette: Palette,
  styles: (t: Theme) => T
): T {
  let sheet = sheets.get(palette) as T | undefined;
  if (!sheet) {
    sheet = createStyles(styles);
    sheets.set(palette, sheet);
  }
  return sheet;
}

// Common shadow styles
export const shadows = {
  sm: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 2,
    elevation: 2,
  },
  md: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 4,
  },
  lg: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
} as const;
