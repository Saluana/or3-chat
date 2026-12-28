/** Visual attributes shared with a portrait. Never include a name, free text, URL or recipe metadata. */
export type BirdAppearance = Readonly<Record<string, string | number | boolean>>;

type Check = (value: unknown) => boolean;
const color: Check = value => typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value);
const flag: Check = value => typeof value === 'boolean';
const range = (min: number, max: number, integer = false): Check => value =>
    typeof value === 'number' && value >= min && value <= max && (!integer || Number.isInteger(value));
function choice(values: string): Check {
    const options = new Set(values.split(' '));
    return value => typeof value === 'string' && options.has(value);
}

// Deliberately opt in to each Studio field. Future editor features stay private by default.
// Hatching locks props, accessories and playback speed, so they never travel with the portrait.
const visual: Record<string, Check> = {
    bodyColor: color,
    bellyColor: color,
    wingColor: color,
    crestColor: color,
    tailColor: color,
    beakColor: color,
    footColor: color,
    footwear: choice('none sneakers slippers'),
    footSize: range(0.5, 1.2),
    footStyle: choice('classic toes pads webbed'),
    legLength: range(1, 1.6),
    accentColor: color,
    secondaryColor: color,
    tertiaryColor: color,
    eyeColor: color,
    scarfColor: color,
    bodyShape: choice('egg pear puff taper bean upright boxy orb bobble plump broad waisted corvid diver'),
    shoulders: range(0.84, 1.16),
    hips: range(0.78, 1.22),
    bellyDepth: range(0.78, 1.24),
    torsoLength: range(0.8, 1.22),
    width: range(0.88, 1.12),
    height: range(0.9, 1.1),
    roundness: range(0.8, 1.2),
    eyeSize: range(0.7, 1.12),
    eyeSpacing: range(0.9, 1.12),
    beakSize: range(0.8, 1.2),
    crestSize: range(0.7, 1.3),
    wingSize: range(0.85, 1.15),
    fluff: range(0.4, 1.4),
    coarseness: range(1, 2.5),
    crestSweep: range(0.65, 1.32),
    crestMirror: flag,
    rayCount: range(3, 9, true),
    beakWidth: range(0.8, 1.2),
    beakLength: range(0.8, 1.25),
    eyeBulge: range(0, 1),
    pupilSize: range(0.72, 1.22),
    crest: choice('double radial rainbow streak rolled tuft blades leaves windswept curl wisps swoop pair bearTuft sprigs mane trio floppy quiff comb feelers spout flick seedling earTufts buzzCut crewCut sidePart texturedFringe sweptBob longLayers highPonytail messyBun coils centerPart silverSides hollywood updo bob braids buns none'),
    wings: choice('classic layered tipped slashed starry dotted scalloped barred gradient plush hands'),
    wingShape: choice('match full long rounded fingers paddle petals swept pinions claw fins coverts hiddenFeather wraparound'),
    tipSize: range(0.7, 1.5),
    tailLift: range(0, 1),
    tailStyle: choice('match plain tipped layered plumes shell bloom fork wedge fan fluke tiered bud banded none'),
    marking: choice('bib star solid speckles mask round oval seeds stitched iridescent fade gorget scales scallops penguin tide blush owl'),
    beakStyle: choice('classic steel frown smirk long hooked diamond needle arched scoop spade button seed duck owlet'),
    cereColor: color,
    wattles: flag,
    wattleColor: color,
    roundEars: flag,
    stubble: flag,
    wireRims: flag,
    crownTuft: flag,
    denim: flag,
    tear: flag,
    ears: flag,
    cuffs: flag,
    expression: choice('happy cheerful curious skeptical calm bright shy deadpan sleepy weary unimpressed pleading adoring sideEye cross worried smug focused'),
    stance: choice('perched standing'),
    outfit: choice('none apron dress hoodie safetyVest windbreaker mantle velvet sunset quilted daisy graphicTee turtleneck tuxedo robe'),
    jacketColor: color,
    mustache: flag,
    mustacheColor: color,
    dressColor: color,
    lashes: choice('none winged flicks fan'),
    apronColor: color,
    strapColor: color,
    hat: choice('none topper detective tiara hardhat trucker forestHood santa trapper headphones wingedCap rainHat sleepMask'),
    hatColor: color,
    neckwear: choice('none bow knit pearls ribbed collar chain bell timepiece rope ruff kerchief meander'),
    neckColor: color,
    brooch: flag,
    brows: flag,
    beadEyes: flag,
    irises: flag,
    irisColor: color,
    scarf: flag,
};

export function isBirdAppearance(value: unknown): value is BirdAppearance {
    return !!value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'bodyColor') &&
        Object.entries(value).every(([key, item]) => Object.hasOwn(visual, key) && visual[key]!(item));
}

/** For the host's saved hatches and a newly kept local preview, before it enters the artwork cache. */
export function birdAppearanceFromRecipe(recipe: unknown): BirdAppearance | undefined {
    if (typeof recipe !== 'string' || recipe.length > 8192) return;
    try {
        const data = JSON.parse(recipe) as { version?: unknown; pose?: unknown; config?: unknown } | null;
        if (data?.version !== 1 || data.pose !== 'portrait' || !data.config || typeof data.config !== 'object') return;
        const appearance = Object.fromEntries(Object.entries(data.config).filter(([key]) => Object.hasOwn(visual, key)));
        if (appearance.wingShape === 'hands') appearance.wingShape = 'hiddenFeather'; // Legacy Studio shape.
        if (isBirdAppearance(appearance)) return appearance;
    } catch {
        // A damaged or unsupported recipe still has an independent portrait.
    }
}
