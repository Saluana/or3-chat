// No application icon registry is installed in the standalone diagram fixture.
export const tryUseNuxtApp = () => null;
export const useNuxtApp = () => ({});
export const useAppConfig = () => ({});
export const useIcon = (name: string) => ({ value: name });
export default function Icon() {
    return null;
}
