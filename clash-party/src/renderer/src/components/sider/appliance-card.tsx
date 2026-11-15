import { Button, Card, CardBody, CardFooter } from '@heroui/react'
import { IoConstructOutline } from 'react-icons/io5'
import { useLocation } from 'react-router-dom'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { getSiderCardClassName } from '@renderer/utils/sider'
import React from 'react'
import { useTranslation } from 'react-i18next'
import { isDockerRuntime } from '@renderer/utils/webIpc'
import SiderItem from './sider-item'

interface Props {
  iconOnly?: boolean
  expanded?: boolean
}

const ApplianceCard: React.FC<Props> = (props) => {
  const { t } = useTranslation()
  const { appConfig } = useAppConfig()
  const { iconOnly, expanded } = props
  const cardLabel = t(isDockerRuntime() ? 'sider.cards.applianceDocker' : 'sider.cards.appliance')
  const { applianceCardStatus = 'col-span-2', disableAnimations = false } = appConfig || {}
  const location = useLocation()
  const match = location.pathname.includes('/appliance')
  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({
    id: 'appliance'
  })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  if (iconOnly) {
    return (
      <SiderItem
        className={applianceCardStatus}
        title={cardLabel}
        route="/appliance"
        icon={<IoConstructOutline className="text-[20px]" />}
        expanded={expanded}
      />
    )
  }

  return (
    <div
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 'calc(infinity)' : undefined
      }}
      className={applianceCardStatus}
    >
      <Card
        fullWidth
        ref={setNodeRef}
        {...attributes}
        {...listeners}
        data-active={match}
        data-animated={!disableAnimations}
        disableAnimation={disableAnimations}
        className={getSiderCardClassName(match, disableAnimations, isDragging)}
      >
        <CardBody className="pb-1 pt-0 px-0">
          <div className="flex justify-between">
            <Button
              isIconOnly
              className="bg-transparent pointer-events-none"
              variant="flat"
              color="default"
            >
              <IoConstructOutline
                color="default"
                className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
              />
            </Button>
          </div>
        </CardBody>
        <CardFooter className="pt-1">
          <h3
            className={`text-md font-bold text-ellipsis whitespace-nowrap overflow-hidden ${match ? 'text-primary-foreground' : 'text-foreground'}`}
          >
            {cardLabel}
          </h3>
        </CardFooter>
      </Card>
    </div>
  )
}

export default ApplianceCard
