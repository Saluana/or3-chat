declare module 'vue-router' {
    interface RouteMeta {
        lockPageProtected?: boolean;
        lockPageSignInRequired?: boolean;
    }
}

export {};