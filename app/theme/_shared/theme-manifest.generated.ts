/** Auto-generated metadata-only theme manifest. Do not edit manually. */
import type { ThemeSwatches } from '../../core/theme/theme-swatch';
import type { WorkspaceProfileV1 } from '../../core/workspace-profiles/schema';

export interface GeneratedThemeMetadata {
    name: string;
    dirName: string;
    displayName?: string;
    description?: string;
    swatches?: ThemeSwatches;
    isDefault: boolean;
    stylesheets: readonly string[];
    hasCssSelectorStyles: boolean;
    workspaceProfiles?: readonly WorkspaceProfileV1[];
    recommendedWorkspaceProfileId?: string;
}

export const GENERATED_THEME_METADATA: readonly GeneratedThemeMetadata[] = [
    {
        "name": "blank",
        "dirName": "blank",
        "displayName": "Blank theme",
        "description": "ChatGPT-inspired clean minimal theme",
        "swatches": {
            "light": {
                "surface": "#ffffff",
                "accents": [
                    "#0d0d0d",
                    "#8f8f8f",
                    "#0d0d0d"
                ]
            },
            "dark": {
                "surface": "#212121",
                "accents": [
                    "#ffffff",
                    "#9e9e9e",
                    "#ffffff"
                ]
            }
        },
        "isDefault": false,
        "stylesheets": [
            "~/theme/blank/styles.css"
        ],
        "hasCssSelectorStyles": true
    },
    {
        "name": "carbon",
        "dirName": "carbon",
        "displayName": "Carbon",
        "description": "IBM Carbon Design System: Plex type, 2x grid, flat layers and productive motion",
        "swatches": {
            "light": {
                "surface": "#ffffff",
                "accents": [
                    "#0f62fe",
                    "#393939",
                    "#0043ce"
                ]
            },
            "dark": {
                "surface": "#161616",
                "accents": [
                    "#0f62fe",
                    "#6f6f6f",
                    "#78a9ff"
                ]
            }
        },
        "isDefault": false,
        "stylesheets": [
            "~/theme/carbon/styles.css"
        ],
        "hasCssSelectorStyles": true
    },
    {
        "name": "cyberpunk",
        "dirName": "cyberpunk",
        "displayName": "Cyberpunk",
        "description": "Neon-drenched dark theme with electric cyan, hot red accents, and angular UI inspired by cyberpunk game interfaces",
        "swatches": {
            "light": {
                "surface": "#dce4ec",
                "accents": [
                    "#00b8d4",
                    "#ff003c",
                    "#fcf206"
                ]
            },
            "dark": {
                "surface": "#0a0e17",
                "accents": [
                    "#00e5ff",
                    "#ff1744",
                    "#fcf206"
                ]
            }
        },
        "isDefault": false,
        "stylesheets": [
            "./styles.css"
        ],
        "hasCssSelectorStyles": true
    },
    {
        "name": "liquid-glass",
        "dirName": "liquid-glass",
        "displayName": "Liquid Glass",
        "description": "Frosted, light-bending glass over a soft blue atmosphere",
        "swatches": {
            "light": {
                "surface": "#f5f8fc",
                "accents": [
                    "#0a7aff",
                    "#2f86d6",
                    "#5b5bd6"
                ]
            },
            "dark": {
                "surface": "#0e1524",
                "accents": [
                    "#4aa3ff",
                    "#7cb8ec",
                    "#a5a3ff"
                ]
            }
        },
        "isDefault": false,
        "stylesheets": [
            "~/theme/liquid-glass/styles.css"
        ],
        "hasCssSelectorStyles": true
    },
    {
        "name": "material",
        "dirName": "material",
        "displayName": "Material",
        "description": "Google Material Design 3: dynamic color roles, Roboto type scale, tonal surfaces, state layers and Material Symbols",
        "swatches": {
            "light": {
                "surface": "#F7F9FC",
                "accents": [
                    "#0875BC",
                    "#2E6F9F",
                    "#007EAA"
                ]
            },
            "dark": {
                "surface": "#111418",
                "accents": [
                    "#9CCBFF",
                    "#B9CADA",
                    "#7AD4E8"
                ]
            }
        },
        "isDefault": false,
        "stylesheets": [
            "~/theme/material/styles.css"
        ],
        "hasCssSelectorStyles": true
    },
    {
        "name": "retro",
        "dirName": "retro",
        "displayName": "Retro theme",
        "description": "Classic retro aesthetic with pixel-perfect styling and nostalgic vibes",
        "swatches": {
            "light": {
                "surface": "#ffffff",
                "accents": [
                    "#086DB8",
                    "#ff6b6b",
                    "#ffe66d"
                ]
            },
            "dark": {
                "surface": "#1A1E23",
                "accents": [
                    "#5BA3D4",
                    "#ffb3b3",
                    "#ffe66d"
                ]
            }
        },
        "isDefault": false,
        "stylesheets": [
            "~/theme/retro/styles.css"
        ],
        "hasCssSelectorStyles": true
    }
] as const;
