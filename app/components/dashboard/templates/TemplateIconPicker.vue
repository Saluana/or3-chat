<script setup lang="ts">
import { templateIcons } from "~~/shared/workspace-templates/schema";
import { readTemplateImage } from "./template-image";
import TemplateIcon from "./TemplateIcon.vue";

const props = defineProps<{
  label: string;
  fallback?: string;
  initial?: string;
  validateUpload?: (image: string) => void;
}>();
const toast = useToast();
const model = defineModel<string>();
const emit = defineEmits<{ uploading: [busy: boolean] }>();
const open = ref(false);
const fileInput = ref<HTMLInputElement>();
const loading = ref(false);
const error = ref("");
let active = true;
onScopeDispose(() => {
  active = false;
  if (loading.value) emit("uploading", false);
});
function choose(value?: string) {
  model.value = value;
  open.value = false;
}
async function upload(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  loading.value = true;
  emit("uploading", true);
  error.value = "";
  try {
    const image = await readTemplateImage(file, "icon");
    if (!active) return;
    try {
      props.validateUpload?.(image);
    } catch (cause) {
      toast.add({ title: (cause as Error).message, color: "error" });
      return;
    }
    choose(image);
  } catch (cause) {
    error.value =
      cause instanceof Error ? cause.message : "Could not read this image.";
  } finally {
    loading.value = false;
    if (active) emit("uploading", false);
  }
}
const choices = templateIcons.map((value) => {
  const words = value.slice("i-lucide-".length).replaceAll("-", " ");
  return { value, label: words.charAt(0).toUpperCase() + words.slice(1) };
});
</script>

<template>
  <UPopover v-model:open="open" :content="{ align: 'start' }" @update:open="error = ''">
    <!-- Callers may supply their own trigger, such as the icon on the visual editor canvas. -->
    <slot>
      <UButton
        type="button"
        square
        color="neutral"
        variant="outline"
        :aria-label="label"
        :title="label"
        class="size-10 shrink-0 overflow-hidden p-0"
      >
        <TemplateIcon
          :value="model"
          :fallback="fallback"
          :initial="initial"
          class="size-5"
        />
      </UButton>
    </slot>
    <template #content>
      <div class="flex w-60 flex-col gap-2 p-3">
        <div
          class="grid grid-cols-5 gap-1"
          role="group"
          aria-label="Choose an icon"
        >
          <UButton
            v-for="choice in choices"
            :key="choice.value"
            type="button"
            square
            color="neutral"
            :variant="model === choice.value ? 'soft' : 'ghost'"
            :icon="choice.value"
            :title="choice.label"
            :aria-label="choice.label"
            :aria-pressed="model === choice.value"
            :disabled="loading"
            @click="choose(choice.value)"
          />
        </div>
        <input
          ref="fileInput"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          class="hidden"
          aria-label="Upload icon image"
          @change="upload"
        />
        <UButton
          type="button"
          color="neutral"
          variant="outline"
          icon="i-lucide-image-up"
          :loading="loading"
          @click="fileInput?.click()"
          >Upload image</UButton
        >
        <UButton
          v-if="model"
          type="button"
          color="neutral"
          variant="ghost"
          icon="i-lucide-rotate-ccw"
          :disabled="loading"
          @click="choose(undefined)"
          >{{
            initial ? "Reset to initial" : "Reset to category icon"
          }}</UButton
        >
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
      </div>
    </template>
  </UPopover>
</template>
