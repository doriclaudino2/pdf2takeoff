// Core data types shared by every pdf2takeoff surface (web app, CLI, MCP).
// Pure data — no environment dependencies.

export type Pt = { x: number; y: number };

export type MarkupType = 'length' | 'area' | 'count' | 'perimeter' | 'volume' | 'angle' | 'note';

/** Fill texture for an area/volume markup (Trello-style: colour + pattern
 *  + opacity together tell areas apart, not colour alone). */
export type FillPattern = 'solid' | 'diagonal' | 'crosshatch' | 'dots' | 'horizontal' | 'vertical';

export type ItemKind = 'Door' | 'Window' | 'Space';
export type DoorType = 'swing' | 'double_swing' | 'sliding' | 'pocket' | 'bifold' | 'garage' | 'french_glazed' | 'other';
export type GlazingType = 'unit' | 'sliding_glass_door' | 'french_door' | 'glazed_opening' | 'other';
export type SpaceKind = 'room' | 'open_plan_zone' | 'hallway' | 'closet' | 'storage_utility' | 'wet' | 'stair' | 'outdoor' | 'garage' | 'other';
export type WetKind = 'none' | 'wc' | 'bathroom' | 'shower' | 'sauna' | 'washroom' | 'lavatory';
export type ItemSource = 'model' | 'vector' | 'cv' | 'ocr' | 'user';

export interface ItemAttrs {
  kind: ItemKind;
  source: ItemSource;
  /** Door: construction type, leaf count (double = 2) and whether it serves a closet or wardrobe. */
  doorType?: DoorType;
  leaves?: number;
  closet?: boolean;
  /** Window: glazing type; units sharing a group id on the same page form one Window group. */
  glazingType?: GlazingType;
  group?: string;
  /** Space: kind, printed room name, whether walls enclose it, bedroom by its label, wet-room type. */
  spaceKind?: SpaceKind;
  roomLabel?: string;
  enclosed?: boolean;
  bedroom?: boolean;
  wetKind?: WetKind;
  /** Self-consistency: how many independent runs proposed this item, out of how many. */
  agreement?: { runs: number; of: number };
}

export interface Markup {
  id: string;
  page: number; // 1-based
  type: MarkupType;
  label: string;
  points: Pt[]; // PDF user space (origin bottom-left)
  createdAt: number;
  /** Volume only: the extrusion depth in metres. */
  depth?: number;
  /** Review status: 'check' = needs verification, 'confirmed' = verified. */
  status?: 'check' | 'confirmed';
  /** Layer name; absent = the default layer. */
  layer?: string;
  /** Area/volume only: the fill's own colour, texture and opacity, assigned
   *  when the area is created so each new area looks different (see
   *  nextAreaFill in render.ts). Absent = the type's default colour, solid. */
  fillColor?: string;
  fillPattern?: FillPattern;
  fillOpacity?: number;
  /** Count markups only: set when this markup is a proposed or confirmed door, Window or space (see inventory.ts). */
  item?: ItemAttrs;
  /**
   * Hierarchy: the room (area markup id) this item belongs to, when the
   * person moved it there by hand. Absent = derived from where the item
   * sits on the plan (inside a room polygon, else the nearest room).
   * Rule: an item belongs to the room whose wall it sits in — a door to
   * the room it opens into (swing side), a glazed opening to the room inside its
   * exterior wall. `roomUncertain` marks the guess the app made when the
   * swing side could not be determined: "confirm room".
   */
  roomId?: string;
  roomUncertain?: boolean;
}

export interface Calibration {
  metersPerPt: number;
  source: string; // e.g. 'measured 12.00 m' or 'preset 1:100'
}

export interface ScanHit {
  x: number; // centre, PDF points
  y: number;
  label?: string; // class name when the provider knows it
  score?: number; // match/confidence 0..1
}

export type ScanResult =
  | {
      hits: ScanHit[];
      provider: 'cv' | 'detector' | 'vector';
      templatePx?: number;
      note?: string;
      truncated?: boolean;
      /** Tier 1 only: set when the line-removal pre-pass produced this result. */
      lineRemoval?: { trigger: string; strokeWidth: number; minRun: number; removedPx: number };
      /** Tier 1 only: the matching stage's settings and what each step did. */
      cv?: {
        /** Signature distance threshold the hits were taken at. */
        matchDistance: number;
        /** 'auto' when read off the sheet's distance distribution, 'option' when passed in, 'default' otherwise. */
        thresholdSource: 'auto' | 'option' | 'default';
        /** Candidate components that passed the size and fill bands (the distribution the threshold was read from). */
        candidates: number;
        /** Template-expansion rounds that added templates (0 = base template only). */
        expansionRounds: number;
        /** Templates matched against after expansion (1 = the clicked symbol). */
        templates: number;
        /** Set when expansion was cut short, and why. */
        expansionStopped?: string;
        /** Text boxes erased from the ink mask before matching. */
        textBoxesMasked?: number;
      };
    }
  | { error: string };
