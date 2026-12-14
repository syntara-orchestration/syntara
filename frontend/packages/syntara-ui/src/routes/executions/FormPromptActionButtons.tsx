import { SynButton } from '../../components/SynButton'

type FormPromptActionButtonsProps = Readonly<{
  isLoading?: boolean
  isDisabled?: boolean
  onRespondClick: () => void
}>

export function FormPromptActionButtons({ isLoading, isDisabled, onRespondClick }: FormPromptActionButtonsProps) {
  const disabled = isLoading || isDisabled
  return (
    <SynButton
      variant="primary"
      isLoading={isLoading}
      isAriaDisabled={disabled}
      onClick={disabled ? undefined : onRespondClick}
    >
      Respond to prompt
    </SynButton>
  )
}
