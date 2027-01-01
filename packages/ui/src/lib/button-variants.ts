import { cva } from "class-variance-authority";
import { cn } from "./utils";

export const buttonVariants = cva(
	cn(
		"group/button inline-flex shrink-0 items-center justify-center rounded-md text-xs/4 font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 ease-out select-none contain-layout touch:min-h-(--button-touch,var(--spacing-touch)) touch:min-w-(--button-touch,var(--spacing-touch)) disabled:pointer-events-none unavailable:text-(--nv-ink-2)! unavailable:no-underline! aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 **:data-[slot=kbd]:hidden **:[@media(hover:hover)]:data-[slot=kbd]:inline-flex **:data-[slot=kbd]:size-4 **:data-[slot=kbd]:items-center **:data-[slot=kbd]:justify-center **:data-[slot=kbd]:rounded-sm **:data-[slot=kbd]:bg-current/10 **:data-[slot=kbd]:text-2xs **:data-[slot=kbd]:font-medium **:data-[slot=kbd]:leading-4",
	),
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground shadow-button-primary hover:bg-primary-hover unavailable:bg-(--nv-raised-2)! unavailable:shadow-none!",
				outline:
					"shadow-button-neutral unavailable:bg-transparent! unavailable:shadow-[inset_0_0_0_1px_var(--border)]! hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
				secondary:
					"bg-secondary text-secondary-foreground shadow-button-neutral unavailable:bg-transparent! unavailable:shadow-[inset_0_0_0_1px_var(--border)]! hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
				ghost:
					"unavailable:bg-transparent! hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground dark:hover:bg-muted/50",
				destructive:
					"bg-destructive/10 text-destructive unavailable:bg-transparent! unavailable:shadow-[inset_0_0_0_1px_var(--border)]! hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30",
				link: "text-primary underline-offset-4 hover:underline",
			},
			size: {
				default:
					"h-7 gap-1 px-2 text-xs/4 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
				sm:
					"h-6 gap-1 px-2 text-xs/4 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
				lg:
					"h-8 gap-1 px-2.5 text-xs/4 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
				icon: "size-7 [&_svg:not([class*='size-'])]:size-3.5",
				"icon-sm": "size-6 [&_svg:not([class*='size-'])]:size-3.5",
				"icon-lg": "size-8 [&_svg:not([class*='size-'])]:size-4",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);
