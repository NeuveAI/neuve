import { cva } from "class-variance-authority";
import { cn } from "./utils";

export const buttonVariants = cva(
	cn(
		"group/button inline-flex shrink-0 items-center justify-center rounded-md text-xs/4 font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 ease-out select-none contain-layout touch:min-h-(--button-touch,var(--spacing-touch)) touch:min-w-(--button-touch,var(--spacing-touch)) disabled:pointer-events-none unavailable:bg-transparent! aria-disabled:font-normal unavailable:text-muted-foreground! unavailable:no-underline! unavailable:shadow-[inset_0_0_0_1px_var(--border)]! aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 **:data-[slot=kbd]:hidden **:[@media(hover:hover)]:data-[slot=kbd]:inline-flex **:data-[slot=kbd]:size-4 **:data-[slot=kbd]:items-center **:data-[slot=kbd]:justify-center **:data-[slot=kbd]:rounded-sm **:data-[slot=kbd]:bg-current/10 **:data-[slot=kbd]:text-2xs **:data-[slot=kbd]:font-medium **:data-[slot=kbd]:leading-4",
	),
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground shadow-button-primary hover:bg-primary-hover unavailable:bg-muted! unavailable:disabled:bg-(--nv-raised-2)! unavailable:disabled:shadow-none!",
				outline:
					"shadow-button-outline hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
				secondary:
					"bg-secondary text-secondary-foreground shadow-button-neutral hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
				ghost:
					"hover:bg-muted hover:text-foreground aria-expanded:bg-(--nv-sta-fill) aria-expanded:text-foreground aria-pressed:bg-(--nv-sta-fill) aria-pressed:text-foreground aria-pressed:hover:bg-[light-dark(#ddd6c6,#38342f)] dark:hover:bg-muted/50 unavailable:text-(--nv-ink-2)! unavailable:shadow-none!",
				destructive:
					"bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30",
				link: "unavailable:shadow-none! text-primary underline-offset-4 hover:underline",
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
