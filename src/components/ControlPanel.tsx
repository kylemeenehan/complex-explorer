import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Slider from '@mui/material/Slider';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { memo, useDeferredValue } from 'react';
import { BigFloat, type BigComplex } from '../math/bigfloat';
import {
  centerDigits,
  makeView,
  MAX_RADIUS,
  type View,
} from '../math/viewport';
import {
  isTwoTone,
  PALETTES,
  PALETTE_IDS,
  type PaletteId,
} from '../render/palettes';
import {
  effectiveMaxIter,
  MAX_ITER_LIMIT,
  pageKeys,
  type PageKind,
  type Settings,
} from '../state/app-state';
import { useAppState } from '../state/AppStateContext';
import { CommitField } from './CommitField';

const parseBig = (s: string) => BigFloat.parse(s);
const parseRadius = (s: string) => {
  const r = BigFloat.parse(s);
  return r && r.sign() > 0 && r.toNumber() <= MAX_RADIUS ? r : null;
};

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Box sx={{ px: 2, py: 1.5 }}>
      <Typography
        variant="overline"
        color="text.secondary"
        component="h2"
        sx={{ lineHeight: 2 }}
      >
        {title}
      </Typography>
      <Stack spacing={1.25}>{children}</Stack>
    </Box>
  );
}

const ViewFields = memo(function ViewFields({
  label,
  view,
  onChange,
  onReset,
  testId,
}: {
  label: string;
  view: View;
  onChange: (update: (previous: View) => View) => void;
  onReset: () => void;
  testId: string;
}) {
  const digits = centerDigits(view);
  return (
    <Section title={label}>
      <CommitField
        label="Centre, real part"
        value={view.re}
        format={(v) => v.toString(digits)}
        parse={parseBig}
        onCommit={(re) => onChange((v) => makeView(re, v.im, v.r))}
        slotProps={{ htmlInput: { 'data-testid': `${testId}-re` } }}
      />
      <CommitField
        label="Centre, imaginary part"
        value={view.im}
        format={(v) => v.toString(digits)}
        parse={parseBig}
        onCommit={(im) => onChange((v) => makeView(v.re, im, v.r))}
      />
      <CommitField
        label="Radius r (half the shorter side)"
        value={view.r}
        format={(v) => v.toString(6)}
        parse={parseRadius}
        onCommit={(r) => onChange((v) => makeView(v.re, v.im, r))}
      />
      <Button size="small" variant="outlined" onClick={onReset}>
        Reset view
      </Button>
    </Section>
  );
});

/** Slider position ↔ iteration count, log scale from 10 to 1,000,000. */
const iterToSlider = (n: number) => Math.log10(n);
const sliderToIter = (v: number) => Math.round(10 ** v);

type SettingsProps = {
  settings: Settings;
  updateSettings: (patch: Partial<Settings>) => void;
};

const ParameterSection = memo(function ParameterSection({
  page,
  c,
  cDigits,
  setC,
  settings: s,
  updateSettings,
}: SettingsProps & {
  page: PageKind;
  c: BigComplex;
  cDigits: number;
  setC: (update: (previous: BigComplex) => BigComplex) => void;
}) {
  return (
    <Section title="Parameter c">
      <Typography variant="body2" color="text.secondary">
        {page === 'mandelbrot'
          ? 'The marked point. Click the set to move it.'
          : 'The constant in f(z) = z² + c.'}
      </Typography>
      <CommitField
        label="Re c"
        value={c.re}
        format={(v) => v.toString(cDigits)}
        parse={parseBig}
        onCommit={(re) => setC((prev) => ({ re, im: prev.im }))}
        slotProps={{ htmlInput: { 'data-testid': 'c-re' } }}
      />
      <CommitField
        label="Im c"
        value={c.im}
        format={(v) => v.toString(cDigits)}
        parse={parseBig}
        onCommit={(im) => setC((prev) => ({ re: prev.re, im }))}
        slotProps={{ htmlInput: { 'data-testid': 'c-im' } }}
      />
      {page === 'explore' && (
        <FormControlLabel
          control={
            <Switch
              checked={s.follow}
              onChange={(e) => updateSettings({ follow: e.target.checked })}
            />
          }
          label="c follows the cursor over the Mandelbrot set"
        />
      )}
    </Section>
  );
});

const IterationSection = memo(function IterationSection({
  iter,
  settings: s,
  updateSettings,
}: SettingsProps & { iter: number }) {
  return (
    <Section title="Iteration">
      <FormControlLabel
        control={
          <Switch
            checked={s.maxIter === 'auto'}
            onChange={(e) =>
              updateSettings({ maxIter: e.target.checked ? 'auto' : iter })
            }
          />
        }
        label="Choose automatically from the zoom depth"
      />
      <Box sx={{ px: 1 }}>
        <Typography variant="body2" id="iter-label">
          Maximum iterations: {iter.toLocaleString()}
        </Typography>
        <Slider
          aria-labelledby="iter-label"
          min={1}
          max={6}
          step={0.01}
          value={iterToSlider(iter)}
          scale={sliderToIter}
          valueLabelDisplay="auto"
          valueLabelFormat={(v) => v.toLocaleString()}
          onChange={(_, v) =>
            updateSettings({ maxIter: sliderToIter(v as number) })
          }
        />
      </Box>
      <CommitField
        label="Maximum iterations"
        value={iter}
        format={String}
        parse={(t) => {
          const n = Number(t);
          return Number.isInteger(n) && n >= 1 && n <= MAX_ITER_LIMIT
            ? n
            : null;
        }}
        onCommit={(n) => updateSettings({ maxIter: n })}
      />
      <CommitField
        label="Bailout radius R"
        helperText="A point has escaped once |z| > R. Any R ≥ 2 gives the same set; larger R makes smoother colouring."
        value={s.bailout}
        format={String}
        parse={(t) => {
          const n = Number(t);
          return Number.isFinite(n) && n >= 2 && n <= 1e8 ? n : null;
        }}
        onCommit={(bailout) => updateSettings({ bailout })}
      />
    </Section>
  );
});

const ColouringSection = memo(function ColouringSection({
  settings: s,
  updateSettings,
}: SettingsProps) {
  // Every escaping point gets the same colour, so these controls do nothing.
  const twoTone = isTwoTone(s.palette);
  const labelColour = twoTone ? 'text.disabled' : undefined;
  return (
    <Section title="Colouring">
      <TextField
        select
        size="small"
        label="Palette"
        value={s.palette}
        helperText={
          twoTone
            ? 'Two-colour palettes show only whether a point escaped, not how fast.'
            : undefined
        }
        onChange={(e) =>
          updateSettings({ palette: e.target.value as PaletteId })
        }
      >
        {PALETTE_IDS.map((id) => (
          <MenuItem key={id} value={id}>
            {PALETTES[id].label}
          </MenuItem>
        ))}
      </TextField>
      <FormControlLabel
        control={
          <Switch
            checked={s.smooth}
            disabled={twoTone}
            onChange={(e) => updateSettings({ smooth: e.target.checked })}
          />
        }
        label="Smooth (continuous) iteration count"
      />
      <Box sx={{ px: 1 }}>
        <Typography variant="body2" id="density-label" color={labelColour}>
          Colour density: {s.density.toFixed(2)} cycles per 64 iterations
        </Typography>
        <Slider
          aria-labelledby="density-label"
          disabled={twoTone}
          min={-2}
          max={2}
          step={0.01}
          value={Math.log10(s.density)}
          scale={(v) => 10 ** v}
          onChange={(_, v) =>
            updateSettings({
              density: Number((10 ** (v as number)).toPrecision(3)),
            })
          }
        />
        <Typography variant="body2" id="offset-label" color={labelColour}>
          Colour offset: {s.offset.toFixed(2)}
        </Typography>
        <Slider
          aria-labelledby="offset-label"
          disabled={twoTone}
          min={0}
          max={0.99}
          step={0.01}
          value={s.offset}
          onChange={(_, v) => updateSettings({ offset: v as number })}
        />
      </Box>
    </Section>
  );
});

const OverlaysSection = memo(function OverlaysSection({
  settings: s,
  updateSettings,
}: SettingsProps) {
  return (
    <Section title="Overlays">
      <FormControlLabel
        control={
          <Switch
            checked={s.grid}
            onChange={(e) => updateSettings({ grid: e.target.checked })}
          />
        }
        label="Axes and grid"
      />
      <FormControlLabel
        control={
          <Switch
            checked={s.orbit}
            onChange={(e) => updateSettings({ orbit: e.target.checked })}
          />
        }
        label="Orbits"
      />
    </Section>
  );
});

/**
 * The parameter panel. It shows the views with useDeferredValue and its
 * sections are memoised: during a pan or zoom the fractal re-renders first,
 * and the panel catches up when the main thread is free.
 */
export function ControlPanel() {
  const api = useAppState();
  const { page, setM, setJ, setC, updateSettings, resetM, resetJ } = api;
  const state = useDeferredValue(api.state);
  const keys = pageKeys(page);
  const s = state.settings;
  const deepest =
    keys.includes('m') && (!keys.includes('j') || state.m.r.cmp(state.j.r) < 0)
      ? state.m
      : state.j;
  const cDigits = Math.max(17, centerDigits(deepest));
  const iter = effectiveMaxIter(s, deepest);
  const settingsProps = { settings: s, updateSettings };

  return (
    <Box sx={{ pb: 4 }} data-testid="control-panel">
      <ParameterSection
        page={page}
        c={state.c}
        cDigits={cDigits}
        setC={setC}
        {...settingsProps}
      />
      <Divider />
      {keys.includes('m') && (
        <ViewFields
          label="Mandelbrot view"
          view={state.m}
          onChange={setM}
          onReset={resetM}
          testId="m"
        />
      )}
      {keys.includes('j') && (
        <ViewFields
          label="Julia view"
          view={state.j}
          onChange={setJ}
          onReset={resetJ}
          testId="j"
        />
      )}
      <Divider />
      <IterationSection iter={iter} {...settingsProps} />
      <Divider />
      <ColouringSection {...settingsProps} />
      <Divider />
      <OverlaysSection {...settingsProps} />
    </Box>
  );
}
