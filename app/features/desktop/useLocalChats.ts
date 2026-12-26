/** Whether this Mac keeps chats made without an account. */
import { onMounted, ref } from 'vue';
import { getDb } from '~/db/client';

export function useLocalChats() {
    const some = ref(false);
    onMounted(async () => {
        try {
            some.value = await getDb().threads.limit(1).count() > 0;
        } catch {
            some.value = true;
        }
    });
    return some;
}
