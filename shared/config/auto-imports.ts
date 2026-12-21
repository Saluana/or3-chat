/** Nuxt 4.7 also discovers the compatibility type re-export in the runtime. */
export function filterPortableClientReexport(imports: { name: string; from: string }[]): void {
    const index = imports.findIndex(item =>
        item.name === 'PortableClientSource' &&
        /[/\\]plugins[/\\]portable-client-runtime\.ts$/.test(item.from)
    );
    if (index !== -1) imports.splice(index, 1);
}
