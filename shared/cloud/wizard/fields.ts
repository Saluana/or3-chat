import type { WizardAnswers, WizardField, WizardFieldType, WizardStep } from './types';

function fieldOfType(type: WizardFieldType) {
    return (
        key: WizardField['key'],
        label: string,
        options?: Omit<WizardField, 'key' | 'type' | 'label'>
    ): WizardField => ({ key, type, label, ...options });
}

/** Construct the same field descriptors for provider details and built-in steps. */
export const field = {
    text: fieldOfType('text'),
    password: fieldOfType('password'),
    boolean: fieldOfType('boolean'),
    select: fieldOfType('select'),
    number: fieldOfType('number'),
    stringList: fieldOfType('multi-string'),
};

export function getVisibleWizardFields(step: WizardStep, answers: WizardAnswers): WizardField[] {
    return step.fields.filter((field) =>
        typeof field.visibleWhen === 'function' ? field.visibleWhen(answers) : true
    );
}
