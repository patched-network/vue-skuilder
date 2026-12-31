// packages/common-ui/cypress/component/StudySessionTimer.cy.ts
import StudySessionTimer from '../../src/components/StudySessionTimer.vue';

const hover = () =>
  cy.get('.timer-container').trigger('pointerenter', { eventConstructor: 'PointerEvent', pointerType: 'mouse' });

describe('StudySessionTimer', () => {
  it('renders correctly with default props', () => {
    cy.mount(StudySessionTimer, {
      props: {
        timeRemaining: 180,
        sessionTimeLimit: 5,
      },
    });

    // Check for the circular progress component
    cy.get('[role="progressbar"]').should('exist');

    // Check for the formatted time text (visible in tooltip)
    hover();
    cy.contains('3:00 left!').should('exist');
  });

  it('changes color when time is low', () => {
    cy.mount(StudySessionTimer, {
      props: {
        timeRemaining: 30, // 30 seconds (below 60 seconds threshold)
        sessionTimeLimit: 5,
      },
    });

    // Check for orange color class (Vuetify uses 'text-orange' with 'darken-3' modifier)
    cy.get('[role="progressbar"]').should('have.class', 'text-orange');

    // Check for the time text
    hover();
    cy.contains('30 seconds left!').should('exist');
  });

  it('pauses from hover, and offers add time only while paused', () => {
    const onAddTime = cy.spy().as('onAddTime');

    cy.mount(StudySessionTimer, {
      props: {
        timeRemaining: 180,
        sessionTimeLimit: 5,
        'onAdd-time': onAddTime,
      },
    });

    hover();
    cy.get('.timer-container .mdi-pause').should('be.visible');
    cy.contains('+1 min').should('not.exist');

    cy.get('.timer-container').click();
    cy.get('.timer-container .mdi-play').should('be.visible');
    cy.contains('+1 min').click();
    cy.get('@onAddTime').should('have.been.calledOnce');
  });

  it('does not offer pause when time is zero', () => {
    cy.mount(StudySessionTimer, {
      props: {
        timeRemaining: 0,
        sessionTimeLimit: 5,
      },
    });

    hover();
    cy.contains('00 seconds left!').should('exist');
    cy.get('.timer-container .mdi-pause').should('not.exist');
  });

  it('displays correct percentage for progress indicator', () => {
    cy.mount(StudySessionTimer, {
      props: {
        timeRemaining: 150, // 2.5 minutes
        sessionTimeLimit: 5, // 5 minutes
      },
    });

    // Progress should be 50% (2.5 minutes of 5 minutes)
    cy.get('[role="progressbar"]').should('have.attr', 'aria-valuenow', '50');
  });

  it('displays correct percentage when under 60 seconds', () => {
    cy.mount(StudySessionTimer, {
      props: {
        timeRemaining: 30, // 30 seconds
        sessionTimeLimit: 5, // 5 minutes
      },
    });

    // Progress should be 50% (30 seconds of 60 seconds in the final minute)
    cy.get('[role="progressbar"]').should('have.attr', 'aria-valuenow', '50');
  });
});
