export type ReviewQuality = 'poor' | 'fair' | 'good';

export type StudyGraphViewMode = 'graph' | 'outline' | 'focus';

export type GenerateTargetMode = 'current' | 'new';

export type ToastType = 'info' | 'success' | 'error';

export type MasteryBadgeVariant = 'neutral' | 'warning' | 'primary' | 'success';

export interface MasteryStyle {
  fill: string;
  stroke: string;
  accent: string;
  text: string;
  badgeVariant: MasteryBadgeVariant;
  label: string;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface LayoutBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface LayoutResult {
  positions: Map<number, Point2D>;
  bounds: LayoutBounds;
}

export interface FitTransform {
  zoom: number;
  pan: Point2D;
}

export interface LayoutInputNode {
  id: number;
  parentId?: number | null;
}

export interface StudySubject {
  id: number;
  name: string;
  description?: string | null;
  nodeCount?: number;
  edgeCount?: number;
  dueCount?: number;
  dueNodes?: number;
  dueNodeCount?: number;
}

export interface LinkedQuestion {
  id: number;
  question: string;
  answer: string;
}

export interface QuestionCandidate {
  id: number;
  question: string;
  answer?: string;
}

export interface StudyGraphNode extends LayoutInputNode {
  subjectId?: number;
  name: string;
  summary?: string | null;
  mastery?: number;
  forgettingStage?: number;
  retention?: number;
  nextReviewDue?: string | null;
  questions?: LinkedQuestion[];
}

export interface StudyGraphEdge {
  id: number;
  subjectId?: number;
  fromId: number;
  toId: number;
  relation?: string | null;
}

export interface NamedStudyGraphEdge extends StudyGraphEdge {
  fromName: string;
  toName: string;
}

export interface StudyGraphData {
  subject: StudySubject;
  nodes: StudyGraphNode[];
  edges: StudyGraphEdge[];
}

export interface StudyGraphFolder {
  id: number;
  name: string;
  questionCount?: number;
}

export interface SubjectDraft {
  id?: number;
  name: string;
  description: string;
}

export interface NodeDraft {
  name: string;
  summary: string;
  parentId: string;
}

export interface EditingGraphNode {
  id: number;
  name: string;
  summary: string;
  parentId?: number | null;
}

export interface StudyGraphRouteState {
  subjectId?: number | string | null;
  nodeId?: number | string | null;
  focusDue?: boolean;
  openGenerate?: boolean;
  folderId?: number | string | null;
  folderName?: string;
}

export interface WorkspaceStatsSummary {
  totalQuestions?: number;
  aiQuestions?: number;
  todayRequests?: number;
  pendingCorrections?: number;
  knowledgeNodeCount?: number;
  subjectCount?: number;
  dueNodeCount?: number;
  configuredPlatformCount?: number;
}

export interface PracticeNavigationState {
  linkedQuestionIds: number[];
  nodeName: string;
  mode: 'smart';
}

export interface FsrsAskTutorPayload {
  id: string;
  type: 'graph';
  label: string;
  subjectId: number | null;
  prompt: string;
}

export interface StudyGraphAskTutorPayload {
  contextBadge: string;
  contextTitle: string;
  subjectId: number | null;
  autoSend: boolean;
  prompt: string;
}
