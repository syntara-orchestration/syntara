import { createContext, useEffect, useRef, type MutableRefObject } from 'react'
import type { FieldValues, UseFormReturn } from 'react-hook-form'

type AutoSubmitFn = () => Promise<boolean>

export const StepEditorAutoSubmitContext = createContext<MutableRefObject<AutoSubmitFn | null>>({ current: null })

export function useStepEditorAutoSubmitRef() {
  return useRef<AutoSubmitFn | null>(null)
}

export function useRegisterAutoSubmit<T extends FieldValues>(
  autoSubmitRef: MutableRefObject<AutoSubmitFn | null>,
  methods: UseFormReturn<T>,
  onSubmit: (data: T) => boolean | void | Promise<boolean | void>,
  { allowIncomplete = false, beforeSubmit }: { allowIncomplete?: boolean; beforeSubmit?: () => void } = {}
) {
  const onSubmitRef = useRef(onSubmit)
  const beforeSubmitRef = useRef(beforeSubmit)
  useEffect(() => {
    onSubmitRef.current = onSubmit
  }, [onSubmit])
  useEffect(() => {
    beforeSubmitRef.current = beforeSubmit
  }, [beforeSubmit])

  useEffect(() => {
    autoSubmitRef.current = async () => {
      let succeeded = false
      try {
        beforeSubmitRef.current?.()
        await methods.handleSubmit(
          async (data) => {
            const result = await onSubmitRef.current(data)
            succeeded = result !== false
          },
          async () => {
            if (allowIncomplete) {
              const result = await onSubmitRef.current(methods.getValues())
              succeeded = result !== false
            }
          }
        )()
      } catch {
        succeeded = false
      }
      return succeeded
    }
    return () => {
      autoSubmitRef.current = null
    }
  }, [autoSubmitRef, methods, allowIncomplete])
}
