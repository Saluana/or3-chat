<template>
    <div class="chat-input-inner-container flex flex-col gap-3.5 m-3.5">
        <slot name="notices" />
        <slot name="editor" />
        <div class="chat-input-bottom-controls flex flex-wrap gap-2.5 w-full items-center">
            <div class="chat-input-bottom-controls-left relative flex-1 flex items-center gap-2 shrink min-w-0">
                <slot name="tools" />
                <slot name="controls" />
            </div>
            <slot name="models" />
            <div class="chat-input-bottom-controls-right flex items-center gap-1">
                <slot name="send" />
            </div>
        </div>
    </div>
</template>
