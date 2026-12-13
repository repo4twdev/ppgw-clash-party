import { Button, Card, CardBody, CardFooter, Chip } from '@heroui/react'
import { IoShieldCheckmarkOutline } from 'react-icons/io5'
import { useLocation } from 'react-router-dom'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { getSiderCardClassName } from '@renderer/utils/sider'
import React from 'react'
import { useTranslation } from 'react-i18next'
import SiderItem from './sider-item'

interface Props {
  iconOnly?: boolean
  expanded?: boolean
}

const GatewayCard: React.FC<Props> = (props) => {
  const { t } = useTranslation()
  const { appConfig } = useAppConfig()
  const { iconOnly, expanded } = props
  const { gatewayCardStatus = 'col-span-1', disableAnimations = false } = appConfig || {}
  const location = useLocation()
  const match = location.pathname.includes('/gateway')
  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({
    id: 'gateway'
  })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  if (iconOnly) {
    return (
      <SiderItem
        className={gatewayCardStatus}
        title={t('sider.cards.gateway')}
        route="/gateway"
        icon={<IoShieldCheckmarkOutline className="text-[20px]" />}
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
      className={gatewayCardStatus}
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
          <div className="flex justify-between items-center pr-2">
            <Button
              isIconOnly
              className="bg-transparent pointer-events-none"
              variant="flat"
              color="default"
            >
              <IoShieldCheckmarkOutline
                color="default"
                className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
              />
            </Button>
            {gatewayCardStatus === 'col-span-2' && (
              <Chip
                size="sm"
                variant="flat"
                color={match ? 'default' : 'success'}
                className="pointer-events-none text-[11px]"
              >
                TPROXY
              </Chip>
            )}
          </div>
        </CardBody>
        <CardFooter className="pt-1">
          <h3
            className={`${gatewayCardStatus === 'col-span-1' ? 'text-sm' : 'text-md'} font-bold text-ellipsis whitespace-nowrap overflow-hidden ${match ? 'text-primary-foreground' : 'text-foreground'}`}
          >
            {t('sider.cards.gateway')}
          </h3>
        </CardFooter>
      </Card>
    </div>
  )
}

export default GatewayCard
