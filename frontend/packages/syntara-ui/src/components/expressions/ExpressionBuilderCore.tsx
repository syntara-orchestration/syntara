/**
 * Core expression builder component with state management
 * Uses useReducer for managing nested expression tree
 */

import { MenuToggle, type MenuToggleElement, SelectList, SelectOption, Stack, StackItem } from '@patternfly/react-core'
import { useCallback, useReducer, useEffect, useRef, useState } from 'react'

import { createDefaultGroup, createDefaultCondition } from '../../utils/expressions/defaults'
import { parseExpression } from '../../utils/expressions/parser'
import { serializeExpression } from '../../utils/expressions/serializer'
import type { Expression, ExpressionNode, ExpressionGroup as ExpressionGroupType } from '../../utils/expressions/types'
import { SynSelect } from '../SynSelect'

import {
  DEFAULT_BUILDER_GROUP_LABEL,
  EXPRESSION_EDITOR_MODE_ARIA_LABEL,
  EXPRESSION_MODE_LABELS,
  type ExpressionEditorMode,
} from './expressionBuilderLabels'
import { ExpressionGroup } from './ExpressionGroup'
import { ExpressionRawEditor } from './ExpressionRawEditor'
import { prepareRootNode } from './prepareRootNode'

type VisualExpressionEditorProps = {
  group: ExpressionGroupType
  onUpdateRoot: (root: ExpressionGroupType) => void
  error?: boolean
}

function VisualExpressionEditor({ group, onUpdateRoot, error }: VisualExpressionEditorProps) {
  return (
    <ExpressionGroup
      group={group}
      onChange={(updates) => onUpdateRoot({ ...group, ...updates })}
      onUpdateChild={(index, node) => {
        const updatedChildren = [...group.children]
        updatedChildren[index] = node
        onUpdateRoot({ ...group, children: updatedChildren })
      }}
      onRemoveChild={(index) => {
        const updatedChildren = group.children.filter((_, i) => i !== index)
        onUpdateRoot({
          ...group,
          children: updatedChildren.length > 0 ? updatedChildren : [createDefaultCondition()],
        })
      }}
      onAddCondition={() => {
        onUpdateRoot({ ...group, children: [...group.children, createDefaultCondition()] })
      }}
      onAddGroup={() => {
        onUpdateRoot({ ...group, children: [...group.children, createDefaultGroup()] })
      }}
      level={0}
      error={error}
    />
  )
}

type ExpressionBuilderCoreProps = {
  /** Current expression value (template string) */
  value: string
  /** Callback when expression changes. Additional args preserve state for round-trip. */
  onChange: (value: string, expressionTree?: Expression, mode?: 'visual' | 'raw') => void
  /** Optional: provide an initial expression tree to avoid lossy string parsing */
  initialExpression?: Expression
  /** Optional: restore the editor mode from a previous session */
  initialMode?: 'visual' | 'raw'
  /** Placeholder text */
  placeholder?: string
  /** Whether to show error state */
  error?: boolean
  /** ID for the component (for label association) */
  id?: string
  /** aria-labelledby for accessibility */
  'aria-labelledby'?: string
}

type EditorMode = ExpressionEditorMode

type BuilderState = {
  expression: Expression

  mode: EditorMode
  rawValue: string
}

type BuilderAction =
  | { type: 'SET_EXPRESSION'; payload: Expression }
  | { type: 'SET_RAW_VALUE'; payload: string }
  | { type: 'TOGGLE_MODE' }
  | { type: 'UPDATE_ROOT'; payload: ExpressionNode | null }

function builderReducer(state: BuilderState, action: BuilderAction): BuilderState {
  switch (action.type) {
    case 'SET_EXPRESSION':
      return {
        ...state,
        expression: action.payload,
        rawValue: serializeExpression(action.payload),
      }

    case 'SET_RAW_VALUE':
      return {
        ...state,
        rawValue: action.payload,
      }

    case 'TOGGLE_MODE': {
      if (state.mode === 'visual') {
        // Switching to raw mode
        return {
          ...state,
          mode: 'raw',
          rawValue: serializeExpression(state.expression),
        }
      } else {
        // Switching to visual mode
        const parsed = parseExpression(state.rawValue)
        // Allow switching to visual mode even if parsing fails (empty or invalid)
        // Show default empty group if no valid expression
        return {
          ...state,
          mode: 'visual',
          expression: parsed.root ? parsed : { root: createDefaultGroup() },
        }
      }
    }

    case 'UPDATE_ROOT':
      return {
        ...state,
        expression: { root: action.payload },
      }

    default:
      return state
  }
}

/**
 * Expression builder core component
 *
 * Manages the expression tree state and provides visual/raw mode toggle
 * Follows the ScheduleBuilderFields pattern for external sync
 */
export function ExpressionBuilderCore(props: ExpressionBuilderCoreProps) {
  const {
    value,
    onChange,
    initialExpression: providedExpression,
    initialMode: providedMode,
    error,
    placeholder,
    id,
    'aria-labelledby': ariaLabelledBy,
  } = props

  // Initialize state — use provided mode if available (preserves user's last choice).
  // Fall back to provided expression tree (preserves nesting structure),
  // then string parsing (which can lose same-operator nesting).
  const [state, reducerDispatch] = useReducer(builderReducer, value, (initialValue): BuilderState => {
    if (providedMode === 'raw') {
      return {
        expression: providedExpression?.root ? providedExpression : { root: createDefaultGroup() },
        mode: 'raw',
        rawValue: initialValue,
      }
    }

    const expression = providedExpression?.root ? providedExpression : parseExpression(initialValue)
    const initialMode: EditorMode = providedMode ?? (!expression.root && initialValue ? 'raw' : 'visual')

    return {
      expression: expression.root ? expression : { root: createDefaultGroup() },
      mode: initialMode,
      rawValue: initialValue,
    }
  })

  // Track previous values to detect external changes
  // Mirror the reducer state in a ref so multiple user actions dispatched in the
  // same tick reduce against the latest state instead of a stale render snapshot.
  const stateRef = useRef(state)
  const prevValueRef = useRef(value)
  const lastEmittedRef = useRef<string | undefined>(undefined)

  // Update local state and mode when value prop changes from external source
  useEffect(() => {
    if (value !== prevValueRef.current && value !== lastEmittedRef.current) {
      const parsed = parseExpression(value)
      let nextState = stateRef.current
      if (parsed.root) {
        nextState = builderReducer(nextState, { type: 'SET_EXPRESSION', payload: parsed })
        reducerDispatch({ type: 'SET_EXPRESSION', payload: parsed })
      } else {
        nextState = builderReducer(nextState, { type: 'SET_EXPRESSION', payload: { root: createDefaultGroup() } })
        nextState = builderReducer(nextState, { type: 'SET_RAW_VALUE', payload: value })
        reducerDispatch({ type: 'SET_EXPRESSION', payload: { root: createDefaultGroup() } })
        reducerDispatch({ type: 'SET_RAW_VALUE', payload: value })
      }
      stateRef.current = nextState
    }
    prevValueRef.current = value
  }, [value])

  // Report edits at the user event that produced them. External value changes are
  // handled by the synchronization effect above and should not be echoed back.
  const dispatchUserAction = useCallback(
    (action: BuilderAction) => {
      const currentState = stateRef.current
      const nextState = builderReducer(currentState, action)
      stateRef.current = nextState
      reducerDispatch(action)

      const newValue = nextState.mode === 'visual' ? serializeExpression(nextState.expression) : nextState.rawValue
      const modeChanged = nextState.mode !== currentState.mode
      const tree = nextState.mode === 'visual' ? nextState.expression : { root: null }

      if (newValue !== value && newValue !== lastEmittedRef.current) {
        lastEmittedRef.current = newValue
        onChange(newValue, tree, nextState.mode)
      } else if (modeChanged) {
        onChange(value, tree, nextState.mode)
      }
    },
    [reducerDispatch, onChange, value]
  )

  const [isModeOpen, setIsModeOpen] = useState(false)

  const handleModeSelect = useCallback(
    (_event: React.MouseEvent | undefined, value: string | number | undefined) => {
      const selected = String(value)
      if ((selected === 'visual' && state.mode === 'raw') || (selected === 'raw' && state.mode === 'visual')) {
        dispatchUserAction({ type: 'TOGGLE_MODE' })
      }
      setIsModeOpen(false)
    },
    [dispatchUserAction, state.mode]
  )

  const modeToggleRef = useCallback(
    (toggleRef: React.Ref<MenuToggleElement>) => (
      <MenuToggle
        ref={toggleRef}
        onClick={() => setIsModeOpen((prev) => !prev)}
        isExpanded={isModeOpen}
        isFullWidth
        aria-label={EXPRESSION_MODE_LABELS[state.mode]}
      >
        {EXPRESSION_MODE_LABELS[state.mode]}
      </MenuToggle>
    ),
    [isModeOpen, state.mode]
  )

  const handleRawChange = (rawValue: string) => {
    dispatchUserAction({ type: 'SET_RAW_VALUE', payload: rawValue })
  }

  const rootNode = prepareRootNode(state.expression)

  return (
    <Stack
      hasGutter
      id={id}
      aria-label={ariaLabelledBy ? undefined : DEFAULT_BUILDER_GROUP_LABEL}
      aria-labelledby={ariaLabelledBy}
      role="group"
    >
      <StackItem>
        <SynSelect
          isOpen={isModeOpen}
          onSelect={handleModeSelect}
          onOpenChange={setIsModeOpen}
          toggle={modeToggleRef}
          selected={state.mode}
        >
          <SelectList aria-label={EXPRESSION_EDITOR_MODE_ARIA_LABEL}>
            <SelectOption value="visual">{EXPRESSION_MODE_LABELS.visual}</SelectOption>
            <SelectOption value="raw">{EXPRESSION_MODE_LABELS.raw}</SelectOption>
          </SelectList>
        </SynSelect>
      </StackItem>

      <StackItem>
        <div
          style={{
            borderRadius: 'var(--pf-t--global--border-radius--default)',
            backgroundColor: 'var(--pf-t--global--color--surface--primary)',
            width: '100%',
            padding: 'var(--pf-t--global--spacer--sm)',
          }}
        >
          {state.mode === 'visual' ? (
            <VisualExpressionEditor
              group={rootNode}
              onUpdateRoot={(root) => dispatchUserAction({ type: 'UPDATE_ROOT', payload: root })}
              error={error}
            />
          ) : (
            <ExpressionRawEditor
              value={state.rawValue}
              onChange={handleRawChange}
              error={error}
              placeholder={placeholder}
            />
          )}
        </div>
      </StackItem>
    </Stack>
  )
}
