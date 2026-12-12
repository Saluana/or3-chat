/** Auto-generated metadata-only theme manifest. Do not edit manually. */
import type { WorkspaceProfileV1 } from '../../core/workspace-profiles/schema';

export interface GeneratedThemeMetadata {
    name: string;
    dirName: string;
    displayName?: string;
    description?: string;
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
        "isDefault": false,
        "stylesheets": [
            "~/theme/retro/styles.css"
        ],
        "hasCssSelectorStyles": true
    }
] as const;
