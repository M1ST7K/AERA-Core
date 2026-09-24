import { describeConnectorContract } from '@aera/connector-testkit'
import { createMockHarness } from './harness'

describeConnectorContract('mock-crm (lead/deal model)', () => createMockHarness('crm'))
describeConnectorContract('mock-commerce (order/payment model)', () =>
  createMockHarness('commerce'),
)
describeConnectorContract('mock-booking (appointment model)', () => createMockHarness('booking'))
