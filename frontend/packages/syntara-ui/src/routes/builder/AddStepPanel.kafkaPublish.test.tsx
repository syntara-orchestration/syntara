import { ActivityTypeEnum } from '@syntara/contracts'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { RegistryStepId } from '../../constants/registryStepIds'

import { AddStepPanel } from './AddStepPanel'
import { StepRegistry } from './registry/StepRegistry'
import registerActionStep from './registry/steps/registerActionStep'
import registerKafkaPublishStep from './registry/steps/registerKafkaPublishStep'

describe('Kafka Publish action selection', () => {
  beforeEach(() => {
    StepRegistry.clear()
    registerActionStep()
    registerKafkaPublishStep()
  })

  afterEach(() => {
    StepRegistry.clear()
  })

  it('shows Kafka Publish inside Action before REST API and script steps', async () => {
    const user = userEvent.setup()
    const { container } = render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} />)

    expect(screen.queryByRole('button', { name: 'Kafka Publish' })).not.toBeInTheDocument()
    expect(
      screen.getByText('Run scripts, make API calls, invoke another published workflow, or publish messages to Kafka.')
    ).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()

    await user.click(screen.getByRole('button', { name: 'Action' }))

    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([
      'Kafka Publish',
      'REST API',
      'Python Script',
      'Bash Script',
    ])
    const kafkaOption = screen.getByRole('button', { name: 'Kafka Publish' })
    expect(within(kafkaOption).getByText('Publish a structured message to a Kafka topic.')).toBeInTheDocument()
    // Upstream removed the option-list Developer Preview label for script steps;
    // the Kafka panel must not resurrect it here.
    expect(screen.queryByText('Developer Preview')).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('routes keyboard selection to the registered Kafka Publish step', async () => {
    const user = userEvent.setup()
    const onSelectStep = vi.fn()
    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} />)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    screen.getByRole('button', { name: 'Kafka Publish' }).focus()
    await user.keyboard('{Enter}')

    expect(onSelectStep).toHaveBeenCalledTimes(1)
    expect(onSelectStep).toHaveBeenCalledWith(ActivityTypeEnum.KAFKA_PUBLISH, null)
    expect(screen.queryByRole('button', { name: 'Kafka Publish' })).not.toBeInTheDocument()
  })

  it('selects the registered Kafka Publish step from a keyword search', async () => {
    const user = userEvent.setup()
    const onSelectStep = vi.fn()
    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} />)

    await user.type(screen.getByRole('textbox', { name: 'Search steps' }), 'message')
    await user.click(screen.getByRole('button', { name: 'Kafka Publish' }))

    expect(onSelectStep).toHaveBeenCalledExactlyOnceWith(ActivityTypeEnum.KAFKA_PUBLISH, null)
  })

  it('keeps the REST API and Script forms routed through Action', async () => {
    const user = userEvent.setup()
    const onSelectStep = vi.fn()
    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} sourceNodeId="trigger-0" />)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    await user.click(screen.getByRole('button', { name: 'REST API' }))
    expect(onSelectStep).toHaveBeenLastCalledWith(RegistryStepId.ACTION, RegistryStepId.ACTION_API)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    await user.click(screen.getByRole('button', { name: 'Python Script' }))
    expect(onSelectStep).toHaveBeenLastCalledWith(RegistryStepId.ACTION, RegistryStepId.ACTION_SCRIPT_PYTHON)
  })
})
