declare module '*.md?raw' {
    const content: string;
    export default content;
}

declare module '~~/public/_documentation/start/overview.md?raw' {
    const content: string;
    export default content;
}

// The shared theme registry also checks Dashboard outside Vite's client types.
declare module '*.svg?url' {
    const url: string;
    export default url;
}
