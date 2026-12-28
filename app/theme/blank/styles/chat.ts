import { chatButtons, chatRules } from '../../_shared/chat-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

export const chatOverrides = chatButtons();

export const chatCssSelectors = selectorStyles(chatRules());
