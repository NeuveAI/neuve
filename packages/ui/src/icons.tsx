import {
	Archive,
	ArchiveRestore,
	ArrowDownToLine,
	ArrowUp,
	ArrowUpFromLine,
	ArrowUpRight,
	Bold,
	Bot,
	Braces,
	Brain,
	Check,
	ChevronDown,
	ChevronRight,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleDot,
	CircleX,
	Cloud,
	Code,
	Columns2,
	Command,
	Copy,
	Database,
	Ellipsis,
	ExternalLink,
	Eye,
	FaceSlightlySmilingPlus,
	File,
	FileArchive,
	FileDiff,
	FileSearch,
	FileText,
	Film,
	Folder,
	FolderSearch,
	GitBranch,
	GitCommitHorizontal,
	GitFork,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	Globe,
	Hand,
	Hash,
	History,
	Hourglass,
	House,
	Image,
	Info,
	Italic,
	Key,
	Laptop,
	LayoutPanelLeft,
	Link,
	List,
	ListChecks,
	ListFilter,
	ListOrdered,
	ListTodo,
	ListTree,
	Loader,
	Lock,
	LogOut,
	type LucideIcon,
	type LucideProps,
	Maximize2,
	MessageCircle,
	MessageSquare,
	MessageSquareDiff,
	Mic,
	Monitor,
	MousePointer,
	MousePointer2,
	MousePointerClick,
	Music,
	PaintBucket,
	PanelLeft,
	Paperclip,
	Pencil,
	Pin,
	PinOff,
	Play,
	Plus,
	Redo2,
	RotateCw,
	Rows2,
	Rows3,
	Search,
	Server,
	Settings,
	Sparkles,
	Square,
	SquareTerminal,
	Strikethrough,
	Terminal,
	TextQuote,
	Trash,
	TextWrap,
	TriangleAlert,
	Type,
	Underline,
	Undo2,
	Users,
	Wrench,
	X,
	Zap,
} from "lucide-react";

// Every icon the package renders is imported here so the icon pack can be swapped in one file.

export type IconProps = LucideProps;

// The UI was laid out against an 18px outline set with a 1.5/18 stroke; Lucide's 2/24 keeps that ratio.
function outline(Icon: LucideIcon) {
	return (props: IconProps) => <Icon size={18} {...props} />;
}

// Compact glyphs (composer, timeline disclosure) were a heavier 20px set with a 2/20 stroke.
function micro(Icon: LucideIcon) {
	return (props: IconProps) => <Icon size={20} strokeWidth={2.4} {...props} />;
}

export const IconArchive = outline(Archive);
export const IconArchiveRestore = outline(ArchiveRestore);
export const IconArrowDownToLine = outline(ArrowDownToLine);
export const IconArrowUpRight = outline(ArrowUpRight);
export const IconBolt = outline(Zap);
export const IconBot = outline(Bot);
export const IconBranch = outline(GitBranch);
export const IconBraces = outline(Braces);
export const IconBrain = outline(Brain);
export const IconCanvas = outline(LayoutPanelLeft);
export const IconCheck = outline(Check);
export const IconChecklist = outline(ListChecks);
export const IconChevronDown = outline(ChevronDown);
export const IconChevronRight = outline(ChevronRight);
export const IconCircleAlert = outline(CircleAlert);
export const IconCircleCheck = outline(CircleCheck);
export const IconCircleDashed = outline(CircleDashed);
export const IconCircleX = outline(CircleX);
export const IconCloud = outline(Cloud);
export const IconCode = outline(Code);
export const IconCommand = outline(Command);
export const IconCommit = outline(GitCommitHorizontal);
export const IconConsole = outline(SquareTerminal);
export const IconCopy = outline(Copy);
export const IconDatabase = outline(Database);
export const IconDots = outline(Ellipsis);
export const IconExit = outline(LogOut);
export const IconExpand = outline(Maximize2);
export const IconExternal = outline(ExternalLink);
export const IconEye = outline(Eye);
export const IconFile = outline(File);
export const IconFileArchive = outline(FileArchive);
export const IconFileDiff = outline(FileDiff);
export const IconFileSearch = outline(FileSearch);
export const IconFileText = outline(FileText);
export const IconFilm = outline(Film);
export const IconFolder = outline(Folder);
export const IconFolderSearch = outline(FolderSearch);
export const IconFork = outline(GitFork);
export const IconGlobe = outline(Globe);
export const IconHand = outline(Hand);
export const IconHash = outline(Hash);
export const IconHistory = outline(History);
export const IconHome = outline(House);
export const IconHourglass = outline(Hourglass);
export const IconImage = outline(Image);
export const IconInfo = outline(Info);
export const IconIssue = outline(CircleDot);
export const IconKey = outline(Key);
export const IconLaptop = outline(Laptop);
export const IconList = outline(List);
export const IconListFilter = outline(ListFilter);
export const IconListTree = outline(ListTree);
export const IconLoader = outline(Loader);
export const IconLock = outline(Lock);
export const IconMerge = outline(GitMerge);
export const IconMessage = outline(MessageCircle);
export const IconMessageSquare = outline(MessageSquare);
export const IconUsers = outline(Users);
export const IconMonitor = outline(Monitor);
export const IconMusic = outline(Music);
export const IconPaintBucket = outline(PaintBucket);
export const IconPencil = outline(Pencil);
export const IconPin = outline(Pin);
export const IconPinOff = outline(PinOff);
export const IconPlay = outline(Play);
export const IconPlus = outline(Plus);
export const IconPoint = outline(MousePointerClick);
export const IconPointer = outline(MousePointer2);
export const IconPointerArrow = outline(MousePointer);
export const IconPullRequest = outline(GitPullRequest);
export const IconPullRequestClosed = outline(GitPullRequestClosed);
export const IconPullRequestDraft = outline(GitPullRequestDraft);
export const IconPush = outline(ArrowUpFromLine);
export const IconRedo = outline(Redo2);
export const IconReact = outline(FaceSlightlySmilingPlus);
export const IconThread = outline(MessageSquare);
export const IconReview = outline(MessageSquareDiff);
export const IconRotate = outline(RotateCw);
export const IconRows = outline(Rows2);
export const IconRowsThree = outline(Rows3);
export const IconSearch = outline(Search);
export const IconServer = outline(Server);
export const IconSettings = outline(Settings);
export const IconSidebar = outline(PanelLeft);
export const IconSplitView = outline(Columns2);
export const IconStop = outline(Square);
export const IconTasks = outline(ListTodo);
export const IconTerminal = outline(Terminal);
export const IconTrash = outline(Trash);
export const IconTextWrap = outline(TextWrap);
export const IconTriangleAlert = outline(TriangleAlert);
export const IconUndo = outline(Undo2);
export const IconWrench = outline(Wrench);
export const IconX = outline(X);

export const IconArrowDownToLineMicro = micro(ArrowDownToLine);
export const IconArrowUpMicro = micro(ArrowUp);
export const IconAttachMicro = micro(Paperclip);
export const IconBoldMicro = micro(Bold);
export const IconBulletListMicro = micro(List);
export const IconCheckMicro = micro(Check);
export const IconChevronDownMicro = micro(ChevronDown);
export const IconChevronRightMicro = micro(ChevronRight);
export const IconCodeBlockMicro = micro(Braces);
export const IconCodeMicro = micro(Code);
export const IconEmojiMicro = micro(FaceSlightlySmilingPlus);
export const IconItalicMicro = micro(Italic);
export const IconLinkMicro = micro(Link);
export const IconListTodoMicro = micro(ListTodo);
export const IconMessageMicro = micro(MessageCircle);
export const IconMicMicro = micro(Mic);
export const IconOrderedListMicro = micro(ListOrdered);
export const IconQuoteMicro = micro(TextQuote);
export const IconSparkleMicro = micro(Sparkles);
export const IconStopFilledMicro = (props: IconProps) => (
	<Square size={20} strokeWidth={2.4} fill="currentColor" {...props} />
);
export const IconStrikeMicro = micro(Strikethrough);
export const IconTextMicro = micro(Type);
export const IconUnderlineMicro = micro(Underline);
export const IconXMicro = micro(X);

function svg(name: string, body: string) {
	return `<svg class="lucide lucide-${name}" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

/** Lucide's SVG markup for emoji-mart's category navigation, which only accepts strings. */
export const emojiCategoryIcons = {
	frequent: svg("clock", '<circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" />'),
	people: svg(
		"face-slightly-smiling",
		'<path d="M15 10V9" /><path d="M16.472 15a6 6 0 01-8.943 0" /><path d="M9 10V9" /><circle cx="12" cy="12" r="10" />',
	),
	nature: svg(
		"leaf",
		'<path d="M11 20a10 10 0 0010-10 25.9 25.9 0 00-1.04-7.281 1 1 0 00-1.755-.325C15.833 5.5 13 5.5 9.8 6.1A7 7 0 0011 20" /><path d="M2 21a5 5 0 012.911-4.544C7.613 15.212 8.351 15.24 11 13" />',
	),
	foods: svg(
		"hamburger",
		'<path d="M12 16H4a2 2 0 1 1 0-4h16a2 2 0 1 1 0 4h-4.25" /><path d="M5 12a2 2 0 0 1-2-2 9 7 0 0 1 18 0 2 2 0 0 1-2 2" /><path d="M5 16a2 2 0 0 0-2 2 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 2 2 0 0 0-2-2q0 0 0 0" /><path d="m6.67 12 6.13 4.6a2 2 0 0 0 2.8-.4l3.15-4.2" />',
	),
	activity: svg(
		"volleyball",
		'<path d="M11 7a16 16 20 0 1 10.98 4.362" /><path d="M12 12a13 13 0 0 1-8.66 5" /><path d="M16.83 13.634a16 16 0 0 1-9.267 7.328" /><path d="M20.66 17A13 13 0 0 0 12 12a13 13 0 0 1 0-10" /><path d="M8.17 15.366a16 16 0 0 1-1.713-11.69" /><circle cx="12" cy="12" r="10" />',
	),
	places: svg(
		"globe",
		'<circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" />',
	),
	objects: svg(
		"lightbulb",
		'<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" /><path d="M9 18h6" /><path d="M10 22h4" />',
	),
	symbols: svg(
		"hash",
		'<line x1="4" x2="20" y1="9" y2="9" /><line x1="4" x2="20" y1="15" y2="15" /><line x1="10" x2="8" y1="3" y2="21" /><line x1="16" x2="14" y1="3" y2="21" />',
	),
	flags: svg(
		"flag",
		'<path d="M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528" />',
	),
};
