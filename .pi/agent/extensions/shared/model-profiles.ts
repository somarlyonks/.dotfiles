/**
 * model-profiles
 *
 * Shared model registry for the model-specific extensions:
 * - `model-theme` uses `accent` for the UI theme and renders `animation` art.
 * - `working-message` uses `working` for the live/past-tense wording.
 *
 * First matching profile wins. Patterns are case-insensitive substrings matched
 * against the model id, name, and provider. Models with no match get the base
 * theme, the default Pi logo animation, and default wording.
 *
 * This directory has no `index.ts`, so Pi's extension discovery skips it: only
 * top-level files and subdirectories with an `index.*` entry are loaded.
 *
 * To add a family, add a profile here (with optional `animation` art).
 */

import type {Model} from '@earendil-works/pi-ai'

export interface WorkingLabels {
    /** Leading text of the live working indicator, present tense. */
    present: string
    /** Past-tense label persisted in the transcript. */
    past: string
}

export interface ProfileAnimation {
    frames: string[][]
    ms: number
    /** Optional cyclic color stops swept diagonally across the frames. */
    gradient?: string[]
}

export interface ModelProfile {
    id: string
    /** Case-insensitive substrings matched against the model id, name, provider. */
    patterns: string[]
    accent: string
    /** Working-indicator wording; omit for the default Working/Worked. */
    working?: WorkingLabels
    animation?: ProfileAnimation
}

/** Every 2nd frame of deepseek-harness' running-whale@2x.png, brailled (7x3 cells). */
const WHALE_FRAMES: string[][] = [
    [
        '⠀⣟⠲⢦⣀⣀⠀',
        '⠀⠈⣹⢠⠤⠾⠋',
        '⠀⠀⠇⠘⠂⠀⠀',
    ],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⢿⠲⢦⣀⣀⠀', '⠀⠀⣹⢠⠤⠽⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⢾⡒⢦⣀⣀⠀', '⠀⠀⣹⢦⠤⠭⠛', '⠀⠀⠏⠘⠂⠀⠀'],
    ['⠀⢿⡒⢦⣀⣀⠀', '⠀⠀⣹⢠⠤⠽⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠰⣗⠲⣤⣀⣀⡀', '⠀⠈⣳⢠⠶⠞⠃', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠰⣖⠶⣄⣀⣀⡀', '⠀⠈⣳⢠⠶⠞⠁', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣗⠲⢤⣀⣀⡀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⢿⠲⢦⣀⣀⠀', '⠀⠀⣹⢢⠤⠽⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⢿⡲⢦⣀⣀⠀', '⠀⠀⣹⢠⠤⠽⠛', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣗⠲⢤⣀⣀⡀', '⠀⠈⣱⢠⠴⠞⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣗⠲⢤⣀⣀⡀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⢿⠲⢦⣀⣀⠀', '⠀⠀⣹⢢⠤⠽⠛', '⠀⠀⠏⠘⠂⠀⠀'],
    ['⠀⢾⡓⢦⣀⡀⠀', '⠀⠀⣹⢢⠤⠽⠛', '⠀⠀⠏⠘⠂⠀⠀'],
    ['⠀⢟⠲⢦⣀⣀⠀', '⠀⠀⣹⢠⠤⠽⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠰⣗⠲⢤⣀⣀⡀', '⠀⠈⣳⢠⠶⠞⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠰⣗⠶⢤⣀⣀⡀', '⠀⠈⣳⢠⠴⠞⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣗⠲⢤⣀⣀⡀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
    ['⠀⣟⠲⢦⣀⣀⠀', '⠀⠈⣹⢠⠤⠾⠋', '⠀⠀⠇⠘⠂⠀⠀'],
]

/**
 * Gemini's four-point sparkle rotating through 90° in 8 steps, brailled (7x3 cells).
 */
const GEMINI_SPARKLE_FRAMES: string[][] = [
    ['⠀⠀⠀⣤⠀⠀⠀', '⠀⠰⢾⣿⡷⠆⠀', '⠀⠀⠀⠛⠀⠀⠀'],
    ['⠀⠀⠀⣠⠀⠀⠀', '⠀⠐⢾⣿⡷⠄⠀', '⠀⠀⠀⠋⠀⠀⠀'],
    ['⠀⠀⠀⢀⡄⠀⠀', '⠀⠈⢻⣿⣧⡀⠀', '⠀⠀⠘⠁⠀⠀⠀'],
    ['⠀⢀⠀⢀⡠⠀⠀', '⠀⠀⢻⣿⣧⠀⠀', '⠀⠀⠊⠁⠀⠁⠀'],
    ['⠀⠠⣀⠀⣀⠄⠀', '⠀⠀⣹⣿⣏⠀⠀', '⠀⠐⠉⠀⠉⠂⠀'],
    ['⠀⠀⢄⡀⠀⡀⠀', '⠀⠀⣼⣿⡟⠀⠀', '⠀⠈⠀⠈⠑⠀⠀'],
    ['⠀⠀⢠⡀⠀⠀⠀', '⠀⢀⣼⣿⡟⠁⠀', '⠀⠀⠀⠈⠃⠀⠀'],
    ['⠀⠀⠀⣄⠀⠀⠀', '⠀⠠⢾⣿⡷⠂⠀', '⠀⠀⠀⠙⠀⠀⠀'],
]

/**
 * Muse's squiggle mark (muse.ai/images/favicon/app-squiggle.svg) rendered from
 * its centerline as a thin braille stroke (11x4 cells, ~1.48:1 aspect),
 * rippling through one sine wave across its width in 8 steps.
 * Coloured by the profile's gradient: the mark's official stops.
 */
const MUSE_SQUIGGLE_FRAMES: string[][] = [
    ['⠀⠀⣀⠀⠀⠀⠀⠀⠀⠀⠀', '⣴⠟⣿⠀⣰⣿⠀⣰⣷⠀⠀', '⠀⠀⣿⣼⠃⣿⡼⠃⣿⣠⠖', '⠀⠀⠛⠁⠀⠉⠀⠀⠉⠁⠀'],
    ['⠀⢀⣤⠀⠀⠀⠀⠀⠀⠀⠀', '⠴⠋⣿⠀⣰⣶⠀⣠⣶⠀⠀', '⠀⠀⣿⣼⠃⣿⣰⠃⣿⣴⠟', '⠀⠀⠙⠁⠀⠛⠁⠀⠉⠁⠀'],
    ['⠀⣠⣤⠀⠀⠀⠀⠀⠀⠀⠀', '⠼⠋⣿⠀⣰⣶⠀⢠⣶⠀⠀', '⠀⠀⣿⡾⠃⣿⣠⠏⣿⣰⠟', '⠀⠀⠈⠀⠀⠛⠁⠀⠛⠁⠀'],
    ['⠀⣠⣶⠀⠀⠀⠀⠀⠀⠀⠀', '⠴⠋⣿⢀⣴⣲⠀⢀⣤⠀⠀', '⠀⠀⢿⡞⠁⣿⣠⠟⣿⣠⠞', '⠀⠀⠀⠀⠀⠙⠋⠀⠻⠃⠀'],
    ['⠀⢠⣶⠀⠀⠀⠀⠀⠀⠀⠀', '⣰⠋⣿⢀⡾⣿⠀⢀⣤⠀⠀', '⠀⠀⢿⠟⠁⣿⣰⠟⣿⢀⡖', '⠀⠀⠀⠀⠀⠈⠁⠀⠿⠋⠀'],
    ['⠀⢀⣴⠀⠀⣀⠀⠀⠀⠀⠀', '⣠⠏⣿⢀⡾⣿⠀⢠⣤⠀⠀', '⠀⠀⣿⡞⠀⣿⣴⠏⣿⢀⡴', '⠀⠀⠈⠀⠀⠈⠁⠀⠻⠏⠀'],
    ['⠀⠀⣤⠀⠀⣀⠀⠀⠀⠀⠀', '⣠⠞⣿⢀⡼⣿⠀⣠⣦⠀⠀', '⠉⠀⣿⡞⠁⢿⡼⠋⣿⢀⡴', '⠀⠀⠈⠀⠀⠀⠀⠀⠻⠋⠀'],
    ['⠀⠀⣠⠀⠀⠀⠀⠀⠀⠀⠀', '⣠⠞⣿⠀⡼⣿⠀⣰⣶⠀⠀', '⠀⠀⣿⡼⠁⣿⠼⠃⣿⣠⡴', '⠀⠀⠙⠁⠀⠀⠀⠀⠙⠋⠀'],
]

export const MODEL_PROFILES: ModelProfile[] = [
    {
        id: 'deepseek',
        patterns: ['deepseek'],
        accent: '#4D6BFE',
        working: {present: 'Deep diving', past: 'Deep dived'},
        animation: {frames: WHALE_FRAMES, ms: 100},
    },
    {
        id: 'muse',
        patterns: ['muse'],
        accent: '#0082FB',
        working: {present: 'Musing', past: 'Mused'},
        animation: {
            frames: MUSE_SQUIGGLE_FRAMES,
            ms: 80,
            gradient: ['#0082FB', '#0064E0', '#0040DC'],
        },
    },
    {
        id: 'gemini',
        patterns: ['gemini'],
        accent: '#4285F4',
        working: {present: 'Aligning', past: 'Aligned'},
        animation: {
            frames: GEMINI_SPARKLE_FRAMES,
            ms: 90,
            gradient: ['#4285F4', '#9B72CB', '#D96570'],
        },
    },
]

export function matchModelProfile (
    model: Model<any> | undefined,
    profiles: ModelProfile[] = MODEL_PROFILES,
): ModelProfile | undefined {
    if (!model) return undefined
    const haystack = [model.id, model.name, model.provider]
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .toLowerCase()
    return profiles.find(profile =>
        profile.patterns.some(pattern => haystack.includes(pattern.toLowerCase())))
}
