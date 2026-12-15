import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import SiteReleaseReview from '../SiteReleaseReview.vue';

const identity = { pluginId: 'qa.example', version: '1.2.3', digest: 'sha256-abc' };
describe('Site release review', () => {
    it('groups related grants while retaining exact permissions and identity', () => {
        const grants = ['posts.read', 'posts.write', 'hooks.register', 'ui.sidebar.register'];
        const view = mount(SiteReleaseReview, { props: {
            ...identity, grants, authority: { trust: 'trusted-host' },
        } });
        expect(view.text()).toContain('without a sandbox');
        expect(view.findAll('li')).toHaveLength(3);
        expect(view.text()).toContain('Read, create and edit workspace posts.');
        const details = view.get('details');
        expect(details.attributes('open')).toBeUndefined();
        for (const value of [...grants, ...Object.values(identity)]) expect(details.text()).toContain(value);
    });
    it('keeps unknown grants and additional scopes visible before expansion', () => {
        const view = mount(SiteReleaseReview, { props: {
            ...identity, grants: ['posts.read', 'new.grant'], authority: {
                trust: 'isolated-client', destinations: [{ host: 'example.org' }], writes: ['other.write'],
            },
        } });
        const items = view.findAll('li').map(row => row.text()).join(' ');
        expect(items).toContain('new.grant');
        expect(items).toContain('example.org');
        expect(items).toContain('other.write');
        expect(items).not.toContain('edit workspace posts');
        expect(view.text()).toContain('isolated browser');
    });
});
