// Minimal augmentations for VS Code API fields not yet in @types/vscode 1.150.
// LanguageModelThinkingPart and model configuration fields are runtime features in VS Code 1.142+.
import "vscode";

declare module "vscode" {
	export class LanguageModelThinkingPart {
		value: string | string[];
		id?: string;
		metadata?: { readonly [key: string]: any };
		constructor(value: string | string[], id?: string, metadata?: { readonly [key: string]: any });
	}

	export interface LanguageModelChatInformation {
		readonly maxContextWindowTokens?: number;
		readonly isDefault?: boolean | { [key: string]: boolean | undefined };
		readonly isUserSelectable?: boolean;
		readonly category?: { label: string; order: number };
		readonly statusIcon?: ThemeIcon;
		readonly configurationSchema?: {
			readonly properties?: {
				readonly [key: string]: Record<string, any> & {
					readonly enumItemLabels?: string[];
					readonly enumDescriptions?: string[];
					readonly group?: string;
				};
			};
		};
	}

	export interface LanguageModelChatCapabilities {
		readonly editTools?: string[];
	}

	export interface ProvideLanguageModelChatResponseOptions {
		readonly modelConfiguration?: { readonly [key: string]: any };
	}
}
